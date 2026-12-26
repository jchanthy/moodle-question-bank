<?php
// This file is part of Moodle - http://moodle.org/

namespace local_qbank_sync\external;

use context_module;
use core_external\external_api;
use core_external\external_function_parameters;
use core_external\external_single_structure;
use core_external\external_value;
use moodle_exception;
use qformat_xml;

defined('MOODLE_INTERNAL') || die();

/**
 * Import Moodle XML questions directly into a Moodle 5.0+ mod_qbank category.
 *
 * @package    local_qbank_sync
 */
class import_xml extends external_api {

    public static function execute_parameters(): external_function_parameters {
        return new external_function_parameters([
            'cmid' => new external_value(PARAM_INT, 'Course module ID of the mod_qbank activity'),
            'categoryid' => new external_value(PARAM_INT, 'Target Moodle question_categories ID (0 = default category)', VALUE_DEFAULT, 0),
            'xml' => new external_value(PARAM_RAW, 'Valid Moodle XML payload'),
            'author_email' => new external_value(PARAM_RAW_TRIMMED, 'Optional uploader email to attribute question authorship', VALUE_DEFAULT, ''),
        ]);
    }

    public static function execute(int $cmid, int $categoryid, string $xml, string $author_email = ''): array {
        global $CFG, $DB, $USER;

        require_once($CFG->libdir . '/questionlib.php');
        require_once($CFG->dirroot . '/question/format.php');
        require_once($CFG->dirroot . '/question/format/xml/format.php');

        $params = self::validate_parameters(self::execute_parameters(), [
            'cmid' => $cmid,
            'categoryid' => $categoryid,
            'xml' => $xml,
            'author_email' => $author_email,
        ]);

        if (trim($params['xml']) === '') {
            throw new moodle_exception('invalidparameter', 'debug', '', 'XML payload cannot be empty.');
        }

        // Resolve uploader's Moodle user ID by email (fallback to current WS user if not found).
        $authoruserid = (int) $USER->id;
        $cleanemail = strtolower(trim((string) $params['author_email']));
        if ($cleanemail !== '') {
            $usersql = "SELECT id FROM {user} WHERE deleted = 0 AND " . $DB->sql_compare_text('LOWER(email)') . " = :email";
            $matcheduser = $DB->get_record_sql($usersql, ['email' => $cleanemail], IGNORE_MULTIPLE);
            if ($matcheduser && !empty($matcheduser->id)) {
                $authoruserid = (int) $matcheduser->id;
            }
        }

        $cm = get_coursemodule_from_id('', $params['cmid'], 0, false, MUST_EXIST);
        if (!in_array($cm->modname, ['qbank', 'quiz'], true)) {
            throw new moodle_exception('invalidcoursemodule', 'error');
        }
        $course = $DB->get_record('course', ['id' => $cm->course], '*', MUST_EXIST);
        $modcontext = context_module::instance($cm->id);

        self::validate_context($modcontext);
        require_capability('moodle/question:add', $modcontext);

        if ($params['categoryid'] > 0) {
            $category = $DB->get_record('question_categories', [
                'id' => $params['categoryid'],
                'contextid' => $modcontext->id,
            ], '*', MUST_EXIST);
        } else {
            $category = question_get_default_category($modcontext->id, true);
        }

        // Detect incoming <idnumber> values that already exist in this Moodle category.
        // We temporarily strip those colliding <idnumber> tags so qformat_xml imports cleanly,
        // then re-attach each newly imported question as version (N+1) on the existing
        // question_bank_entries row — true Moodle 5.0+ in-place versioning with zero duplicates!
        $xmltoprocess = $params['xml'];
        $orderedidnumbers = [];
        $existingbyidnumber = [];

        $prevuseerrors = libxml_use_internal_errors(true);
        $dom = new \DOMDocument('1.0', 'UTF-8');
        if ($dom->loadXML($params['xml'])) {
            $qnodes = $dom->getElementsByTagName('question');
            $qindex = 0;
            foreach ($qnodes as $qnode) {
                $qtype = $qnode->getAttribute('type');
                if ($qtype === 'category' || $qtype === '') {
                    continue;
                }
                $idnum = '';
                foreach ($qnode->childNodes as $child) {
                    if ($child->nodeType === XML_ELEMENT_NODE && $child->nodeName === 'idnumber') {
                        $idnum = trim((string) $child->textContent);
                        if ($idnum !== '') {
                            $existing = $DB->get_record('question_bank_entries', [
                                'questioncategoryid' => $category->id,
                                'idnumber' => $idnum,
                            ], 'id, idnumber');
                            if ($existing) {
                                $existingbyidnumber[$idnum] = $existing;
                                // Strip temporarily so qformat_xml does not fail on unique idnumber.
                                $child->textContent = '';
                            }
                        }
                        break;
                    }
                }
                $orderedidnumbers[$qindex] = $idnum;
                $qindex++;
            }
            if (!empty($existingbyidnumber)) {
                $xmltoprocess = $dom->saveXML();
            }
        }
        libxml_clear_errors();
        libxml_use_internal_errors($prevuseerrors);

        $tempdir = make_request_directory();
        $tempfilepath = $tempdir . '/idg_import.xml';
        file_put_contents($tempfilepath, $xmltoprocess);

        $importedcount = 0;
        $updatedcount = 0;
        $createdcount = 0;
        $skippedcount = 0;
        ob_start();
        try {
            $qformat = new qformat_xml();
            $qformat->setCategory($category);
            $qformat->setContexts([$modcontext]);
            $qformat->setCourse($course);
            $qformat->setFilename($tempfilepath);
            $qformat->setRealfilename('idg_import.xml');
            $qformat->setMatchgrades('nearest');
            $qformat->setCatfromfile(false);
            $qformat->setContextfromfile(false);
            $qformat->setStoponerror(false);

            if (!$qformat->importpreprocess()) {
                throw new moodle_exception('cannotimport', 'question');
            }
            if (!$qformat->importprocess()) {
                throw new moodle_exception('cannotimport', 'question');
            }
            $qformat->importpostprocess();

            $newqids = (isset($qformat->questionids) && is_array($qformat->questionids))
                ? array_values($qformat->questionids)
                : [];
            $importedcount = count($newqids);

            // Helper to compare two imported questions for identical content (so unchanged re-uploads do not bump version).
            // Only applies to simple question_answers-based types; complex types (ddimageortext, ddmarker, match,
            // ddwtos, gapselect, gapfill, etc.) store data in separate qtype tables/files so we always bump version.
            $simpleqtypes = ['multichoice', 'truefalse', 'shortanswer', 'numerical', 'essay'];
            $normalize = function (?string $s): string {
                return trim(preg_replace('/\s+/', ' ', (string) $s));
            };
            $isSameContent = function (int $qidA, int $qidB) use ($DB, $normalize, $simpleqtypes): bool {
                $qa = $DB->get_record('question', ['id' => $qidA], 'id, name, questiontext, generalfeedback, qtype, defaultmark');
                $qb = $DB->get_record('question', ['id' => $qidB], 'id, name, questiontext, generalfeedback, qtype, defaultmark');
                if (!$qa || !$qb) {
                    return false;
                }
                if ($qa->qtype !== $qb->qtype || !in_array($qa->qtype, $simpleqtypes, true)) {
                    return false;
                }
                if (
                    $normalize($qa->name) !== $normalize($qb->name) ||
                    $normalize($qa->questiontext) !== $normalize($qb->questiontext) ||
                    $normalize($qa->generalfeedback) !== $normalize($qb->generalfeedback) ||
                    abs((float) $qa->defaultmark - (float) $qb->defaultmark) > 0.0001
                ) {
                    return false;
                }
                $ansa = array_values($DB->get_records('question_answers', ['question' => $qidA], 'id ASC', 'answer, fraction, feedback'));
                $ansb = array_values($DB->get_records('question_answers', ['question' => $qidB], 'id ASC', 'answer, fraction, feedback'));
                if (count($ansa) !== count($ansb)) {
                    return false;
                }
                for ($i = 0; $i < count($ansa); $i++) {
                    if (
                        $normalize($ansa[$i]->answer) !== $normalize($ansb[$i]->answer) ||
                        abs((float) $ansa[$i]->fraction - (float) $ansb[$i]->fraction) > 0.0001 ||
                        $normalize($ansa[$i]->feedback) !== $normalize($ansb[$i]->feedback)
                    ) {
                        return false;
                    }
                }
                // Compare question tags so tag edits also trigger a new version.
                $tagsa = array_values(\core_tag_tag::get_item_tags_array('core_question', 'question', $qidA));
                $tagsb = array_values(\core_tag_tag::get_item_tags_array('core_question', 'question', $qidB));
                sort($tagsa);
                sort($tagsb);
                if ($tagsa !== $tagsb) {
                    return false;
                }
                return true;
            };

            // Re-attach matched questions as new versions on their existing question_bank_entries,
            // skip unchanged re-uploads, persist <idnumber> on brand-new entries, and attribute authorship.
            $now = time();
            foreach ($newqids as $idx => $newqid) {
                $idnum = $orderedidnumbers[$idx] ?? '';

                // Attribute createdby / modifiedby / timemodified on the newly imported {question} record.
                $qrec = $DB->get_record('question', ['id' => $newqid], 'id, createdby, modifiedby, timemodified');
                if ($qrec) {
                    $qrec->createdby = $authoruserid;
                    $qrec->modifiedby = $authoruserid;
                    $qrec->timemodified = $now;
                    $DB->update_record('question', $qrec);
                }

                $tempqv = $DB->get_record('question_versions', ['questionid' => $newqid]);

                if ($idnum !== '' && isset($existingbyidnumber[$idnum])) {
                    $targetentry = $existingbyidnumber[$idnum];
                    if ($tempqv && (int) $tempqv->questionbankentryid !== (int) $targetentry->id) {
                        $tempentryid = (int) $tempqv->questionbankentryid;
                        $latestqv = $DB->get_record_sql(
                            'SELECT id, questionid, version FROM {question_versions}
                              WHERE questionbankentryid = :entryid
                           ORDER BY version DESC',
                            ['entryid' => $targetentry->id],
                            IGNORE_MULTIPLE
                        );

                        // If content is identical to the latest version in Moodle, delete temporary copy and skip version bump.
                        if ($latestqv && $isSameContent((int) $newqid, (int) $latestqv->questionid)) {
                            question_delete_question((int) $newqid);
                            if (!$DB->record_exists('question_versions', ['questionbankentryid' => $tempentryid])) {
                                $DB->delete_records('question_bank_entries', ['id' => $tempentryid]);
                            }
                            $skippedcount++;
                            continue;
                        }

                        $maxver = $latestqv ? (int) $latestqv->version : 0;
                        $tempqv->questionbankentryid = $targetentry->id;
                        $tempqv->version = $maxver + 1;
                        $tempqv->status = 'ready';
                        $DB->update_record('question_versions', $tempqv);

                        // Remove the orphaned temporary question_bank_entries row if no versions remain.
                        if (!$DB->record_exists('question_versions', ['questionbankentryid' => $tempentryid])) {
                            $DB->delete_records('question_bank_entries', ['id' => $tempentryid]);
                        }
                        $updatedcount++;
                        continue;
                    }
                }

                // Brand-new entry: set ownerid to uploader and ensure idnumber is persisted.
                if ($tempqv) {
                    $newentry = $DB->get_record('question_bank_entries', ['id' => $tempqv->questionbankentryid]);
                    if ($newentry) {
                        $entrychanged = false;
                        if ((int) ($newentry->ownerid ?? 0) !== $authoruserid) {
                            $newentry->ownerid = $authoruserid;
                            $entrychanged = true;
                        }
                        if ($idnum !== '' && trim((string) ($newentry->idnumber ?? '')) === '') {
                            $collision = $DB->record_exists('question_bank_entries', [
                                'questioncategoryid' => $category->id,
                                'idnumber' => $idnum,
                            ]);
                            if (!$collision) {
                                $newentry->idnumber = $idnum;
                                $entrychanged = true;
                            }
                        }
                        if ($entrychanged) {
                            $DB->update_record('question_bank_entries', $newentry);
                        }
                    }
                }
                $createdcount++;
            }
        } finally {
            ob_end_clean();
            if (file_exists($tempfilepath)) {
                @unlink($tempfilepath);
            }
        }

        return [
            'ok' => true,
            'cmid' => (int) $cm->id,
            'categoryid' => (int) $category->id,
            'categoryname' => format_string($category->name, true, ['context' => $modcontext]),
            'importedcount' => (int) ($createdcount + $updatedcount),
            'updatedcount' => (int) $updatedcount,
            'createdcount' => (int) $createdcount,
            'skippedcount' => (int) $skippedcount,
        ];
    }

    public static function execute_returns(): external_single_structure {
        return new external_single_structure([
            'ok' => new external_value(PARAM_BOOL, 'Whether import succeeded'),
            'cmid' => new external_value(PARAM_INT, 'mod_qbank course module ID'),
            'categoryid' => new external_value(PARAM_INT, 'Target question category ID'),
            'categoryname' => new external_value(PARAM_TEXT, 'Target question category name'),
            'importedcount' => new external_value(PARAM_INT, 'Total number of questions created or updated'),
            'updatedcount' => new external_value(PARAM_INT, 'Number of existing questions updated in place (new version)'),
            'createdcount' => new external_value(PARAM_INT, 'Number of brand-new questions created'),
            'skippedcount' => new external_value(PARAM_INT, 'Number of unchanged questions skipped without bumping version'),
        ]);
    }
}

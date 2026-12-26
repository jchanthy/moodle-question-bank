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
 * Export questions from a Moodle 5.0+ mod_qbank category as Moodle XML.
 *
 * @package    local_qbank_sync
 */
class export_xml extends external_api {

    public static function execute_parameters(): external_function_parameters {
        return new external_function_parameters([
            'cmid' => new external_value(PARAM_INT, 'Course module ID of the mod_qbank activity'),
            'categoryid' => new external_value(PARAM_INT, 'Source Moodle question_categories ID'),
        ]);
    }

    public static function execute(int $cmid, int $categoryid): array {
        global $CFG, $DB;

        require_once($CFG->libdir . '/questionlib.php');
        require_once($CFG->dirroot . '/question/format.php');
        require_once($CFG->dirroot . '/question/format/xml/format.php');

        $params = self::validate_parameters(self::execute_parameters(), [
            'cmid' => $cmid,
            'categoryid' => $categoryid,
        ]);

        $cm = get_coursemodule_from_id('', $params['cmid'], 0, false, MUST_EXIST);
        if (!in_array($cm->modname, ['qbank', 'quiz'], true)) {
            throw new moodle_exception('invalidcoursemodule', 'error');
        }
        $course = $DB->get_record('course', ['id' => $cm->course], '*', MUST_EXIST);
        $modcontext = context_module::instance($cm->id);

        self::validate_context($modcontext);
        require_capability('moodle/question:viewall', $modcontext);

        $category = $DB->get_record('question_categories', [
            'id' => $params['categoryid'],
            'contextid' => $modcontext->id,
        ], '*', MUST_EXIST);

        // Ensure every question_bank_entries row in this category has a stable idnumber
        // so pushing edited questions back updates them in place (as new Moodle 5.0+ versions)
        // instead of creating duplicates.
        $entries = $DB->get_records_select(
            'question_bank_entries',
            "questioncategoryid = :catid AND (idnumber IS NULL OR idnumber = '')",
            ['catid' => $category->id],
            'id ASC',
            'id, idnumber'
        );
        foreach ($entries as $entry) {
            $DB->set_field('question_bank_entries', 'idnumber', 'idg-qbe-' . $entry->id, ['id' => $entry->id]);
        }

        ob_start();
        try {
            $qformat = new qformat_xml();
            $qformat->setCategory($category);
            $qformat->setContexts([$modcontext]);
            $qformat->setCourse($course);
            $qformat->setCattofile(true);
            $qformat->setContexttofile(false);

            if (!$qformat->exportpreprocess()) {
                throw new moodle_exception('cannotexport', 'question');
            }
            $xmlcontent = $qformat->exportprocess();
        } finally {
            ob_end_clean();
        }

        $qcount = preg_match_all('/<question\s+type="(?!category")[^"]+"/i', (string) $xmlcontent);

        return [
            'ok' => true,
            'cmid' => (int) $cm->id,
            'categoryid' => (int) $category->id,
            'categoryname' => format_string($category->name, true, ['context' => $modcontext]),
            'questioncount' => (int) ($qcount ?: 0),
            'xml' => (string) $xmlcontent,
        ];
    }

    public static function execute_returns(): external_single_structure {
        return new external_single_structure([
            'ok' => new external_value(PARAM_BOOL, 'Whether export succeeded'),
            'cmid' => new external_value(PARAM_INT, 'mod_qbank course module ID'),
            'categoryid' => new external_value(PARAM_INT, 'Source question category ID'),
            'categoryname' => new external_value(PARAM_TEXT, 'Source question category name'),
            'questioncount' => new external_value(PARAM_INT, 'Number of exported questions'),
            'xml' => new external_value(PARAM_RAW, 'Moodle XML content'),
        ]);
    }
}

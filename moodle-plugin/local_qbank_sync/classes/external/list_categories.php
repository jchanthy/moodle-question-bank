<?php
// This file is part of Moodle - http://moodle.org/

namespace local_qbank_sync\external;

use context_module;
use core_external\external_api;
use core_external\external_function_parameters;
use core_external\external_multiple_structure;
use core_external\external_single_structure;
use core_external\external_value;

defined('MOODLE_INTERNAL') || die();

/**
 * List hierarchical question categories inside a Moodle 5.0+ mod_qbank instance.
 *
 * @package    local_qbank_sync
 */
class list_categories extends external_api {

    public static function execute_parameters(): external_function_parameters {
        return new external_function_parameters([
            'cmid' => new external_value(PARAM_INT, 'Course module ID of the mod_qbank activity'),
        ]);
    }

    public static function execute(int $cmid): array {
        global $DB;

        $params = self::validate_parameters(self::execute_parameters(), [
            'cmid' => $cmid,
        ]);

        $modcontext = context_module::instance($params['cmid']);
        self::validate_context($modcontext);
        require_capability('moodle/question:viewall', $modcontext);

        $records = $DB->get_records(
            'question_categories',
            ['contextid' => $modcontext->id],
            'sortorder ASC, name ASC',
            'id, name, parent, info, sortorder'
        );

        // Count active latest-version questions per category (Moodle 4.0+/5.0+ qbe/qv schema).
        $countssql = "SELECT qbe.questioncategoryid AS catid, COUNT(DISTINCT qbe.id) AS qcount
                        FROM {question_bank_entries} qbe
                        JOIN {question_categories} qc ON qc.id = qbe.questioncategoryid
                       WHERE qc.contextid = :contextid
                    GROUP BY qbe.questioncategoryid";
        $counts = $DB->get_records_sql_menu($countssql, ['contextid' => $modcontext->id]);

        $result = [];
        foreach ($records as $cat) {
            // Skip synthetic 'top' root container (parent = 0) unless needed for reference.
            if ((int) $cat->parent === 0 && strtolower(trim($cat->name)) === 'top') {
                continue;
            }
            $result[] = [
                'id' => (int) $cat->id,
                'name' => format_string($cat->name, true, ['context' => $modcontext]),
                'parent' => (int) $cat->parent,
                'questioncount' => (int) ($counts[$cat->id] ?? 0),
            ];
        }

        return $result;
    }

    public static function execute_returns(): external_multiple_structure {
        return new external_multiple_structure(
            new external_single_structure([
                'id' => new external_value(PARAM_INT, 'Question category ID'),
                'name' => new external_value(PARAM_TEXT, 'Category name'),
                'parent' => new external_value(PARAM_INT, 'Parent category ID'),
                'questioncount' => new external_value(PARAM_INT, 'Number of questions in category'),
            ])
        );
    }
}

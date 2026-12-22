<?php
// This file is part of Moodle - http://moodle.org/

namespace local_qbank_sync\external;

use context_system;
use core_external\external_api;
use core_external\external_function_parameters;
use core_external\external_multiple_structure;
use core_external\external_single_structure;
use core_external\external_value;

defined('MOODLE_INTERNAL') || die();

/**
 * List visible courses in Moodle 5.0+ so users can choose a course by name instead of Course ID.
 *
 * @package    local_qbank_sync
 */
class list_courses extends external_api {

    public static function execute_parameters(): external_function_parameters {
        return new external_function_parameters([
            'search' => new external_value(PARAM_TEXT, 'Optional search filter on course fullname or shortname', VALUE_DEFAULT, ''),
        ]);
    }

    public static function execute(string $search = ''): array {
        global $DB;

        $params = self::validate_parameters(self::execute_parameters(), [
            'search' => $search,
        ]);

        $sysctx = context_system::instance();
        self::validate_context($sysctx);

        $searchterm = trim((string) $params['search']);
        if ($searchterm !== '') {
            $like = '%' . $DB->sql_like_escape($searchterm) . '%';
            $sql = "SELECT id, fullname, shortname
                      FROM {course}
                     WHERE id <> :siteid
                       AND (" . $DB->sql_like('fullname', ':q1', false) . " OR " . $DB->sql_like('shortname', ':q2', false) . ")
                  ORDER BY fullname ASC";
            $records = $DB->get_records_sql($sql, [
                'siteid' => SITEID,
                'q1' => $like,
                'q2' => $like,
            ], 0, 200);
        } else {
            $records = $DB->get_records_select(
                'course',
                'id <> :siteid',
                ['siteid' => SITEID],
                'fullname ASC',
                'id, fullname, shortname',
                0,
                200
            );
        }

        $result = [];
        foreach ($records as $c) {
            $result[] = [
                'id' => (int) $c->id,
                'fullname' => format_string($c->fullname, true, ['context' => $sysctx]),
                'shortname' => format_string($c->shortname, true, ['context' => $sysctx]),
            ];
        }
        return $result;
    }

    public static function execute_returns(): external_multiple_structure {
        return new external_multiple_structure(
            new external_single_structure([
                'id' => new external_value(PARAM_INT, 'Moodle course ID'),
                'fullname' => new external_value(PARAM_TEXT, 'Course full name'),
                'shortname' => new external_value(PARAM_TEXT, 'Course short name'),
            ])
        );
    }
}

<?php
// This file is part of Moodle - http://moodle.org/

namespace local_qbank_sync\external;

use context_course;
use context_module;
use core_external\external_api;
use core_external\external_function_parameters;
use core_external\external_multiple_structure;
use core_external\external_single_structure;
use core_external\external_value;

defined('MOODLE_INTERNAL') || die();

/**
 * List all mod_qbank Question Bank instances inside a Moodle 5.0+ course.
 *
 * @package    local_qbank_sync
 */
class list_qbanks extends external_api {

    public static function execute_parameters(): external_function_parameters {
        return new external_function_parameters([
            'courseid' => new external_value(PARAM_INT, 'Moodle course ID'),
        ]);
    }

    public static function execute(int $courseid): array {
        $params = self::validate_parameters(self::execute_parameters(), [
            'courseid' => $courseid,
        ]);

        $coursecontext = context_course::instance($params['courseid']);
        self::validate_context($coursecontext);

        $modinfo = get_fast_modinfo($params['courseid']);
        $sources = [
            ['modname' => 'qbank', 'prefix' => ''],
            ['modname' => 'quiz',  'prefix' => 'Quiz: '],
        ];

        $result = [];
        foreach ($sources as $src) {
            $instances = $modinfo->get_instances_of($src['modname']);
            foreach ($instances as $cm) {
                if ($cm->deletioninprogress) {
                    continue;
                }
                $modcontext = context_module::instance($cm->id);
                if (!has_capability('moodle/question:viewall', $modcontext)
                    && !has_capability('moodle/question:viewmine', $modcontext)
                    && !has_capability('moodle/question:add', $modcontext)) {
                    continue;
                }
                $result[] = [
                    'cmid' => (int) $cm->id,
                    'instanceid' => (int) $cm->instance,
                    'contextid' => (int) $modcontext->id,
                    'name' => $src['prefix'] . format_string($cm->name, true, ['context' => $modcontext]),
                ];
            }
        }

        return $result;
    }

    public static function execute_returns(): external_multiple_structure {
        return new external_multiple_structure(
            new external_single_structure([
                'cmid' => new external_value(PARAM_INT, 'Course module ID (mod_qbank)'),
                'instanceid' => new external_value(PARAM_INT, 'mod_qbank instance ID'),
                'contextid' => new external_value(PARAM_INT, 'Module context ID'),
                'name' => new external_value(PARAM_TEXT, 'Question bank name'),
            ])
        );
    }
}

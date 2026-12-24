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
 * List Moodle staff users (Site Admins, Managers, Teachers, and Non-editing Teachers / TAs)
 * with their mapped Question Bank role.
 *
 * Role priority (highest wins when a user holds multiple Moodle roles):
 *   1. Site Admin / manager / coursecreator -> 'admin'
 *   2. editingteacher                       -> 'teacher'
 *   3. teacher (non-editing teacher / TA)   -> 'assistant_teacher'
 *
 * @package    local_qbank_sync
 */
class list_staff_users extends external_api {

    public static function execute_parameters(): external_function_parameters {
        return new external_function_parameters([
            'search' => new external_value(PARAM_TEXT, 'Optional search filter on name, username, or email', VALUE_DEFAULT, ''),
        ]);
    }

    public static function execute(string $search = ''): array {
        global $DB, $CFG;

        $params = self::validate_parameters(self::execute_parameters(), [
            'search' => $search,
        ]);

        $sysctx = context_system::instance();
        self::validate_context($sysctx);
        require_capability('moodle/user:viewdetails', $sysctx);

        $staffmap = [];

        $register = function ($user, string $roleshortname, string $approle, int $priority) use (&$staffmap) {
            $email = strtolower(trim((string) ($user->email ?? '')));
            if ($email === '') {
                return;
            }
            $uid = (int) $user->id;
            if (!isset($staffmap[$uid])) {
                $fullname = trim(fullname($user));
                if ($fullname === '') {
                    $fullname = trim((string) ($user->username ?? $email));
                }
                $staffmap[$uid] = [
                    'id' => $uid,
                    'username' => (string) ($user->username ?? ''),
                    'email' => $email,
                    'fullname' => $fullname,
                    'department' => trim((string) ($user->department ?? '')),
                    'moodle_roles_set' => [$roleshortname => true],
                    'app_role' => $approle,
                    'priority' => $priority,
                    'suspended' => !empty($user->suspended),
                ];
            } else {
                $staffmap[$uid]['moodle_roles_set'][$roleshortname] = true;
                if ($priority > $staffmap[$uid]['priority']) {
                    $staffmap[$uid]['app_role'] = $approle;
                    $staffmap[$uid]['priority'] = $priority;
                }
            }
        };

        // 1. Site Administrators from $CFG->siteadmins
        $siteadminids = array_filter(array_map('intval', explode(',', (string) ($CFG->siteadmins ?? ''))));
        if (!empty($siteadminids)) {
            list($insql, $inparams) = $DB->get_in_or_equal($siteadminids, SQL_PARAMS_NAMED, 'sa');
            $admins = $DB->get_records_select(
                'user',
                "id $insql AND deleted = 0",
                $inparams,
                'lastname ASC, firstname ASC'
            );
            foreach ($admins as $u) {
                $register($u, 'siteadmin', 'admin', 30);
            }
        }

        // 2. Role assignments for manager, coursecreator, editingteacher, teacher (TA)
        $rolemap = [
            'manager' => ['app_role' => 'admin', 'priority' => 30],
            'coursecreator' => ['app_role' => 'admin', 'priority' => 25],
            'editingteacher' => ['app_role' => 'teacher', 'priority' => 20],
            'teacher' => ['app_role' => 'assistant_teacher', 'priority' => 10],
        ];

        $shortnames = array_keys($rolemap);
        list($rinsql, $rinparams) = $DB->get_in_or_equal($shortnames, SQL_PARAMS_NAMED, 'rs');

        $sql = "SELECT DISTINCT u.id, u.username, u.email, u.firstname, u.lastname,
                       u.firstnamephonetic, u.lastnamephonetic, u.middlename, u.alternatename,
                       u.department, u.suspended, r.shortname AS roleshortname
                  FROM {role_assignments} ra
                  JOIN {role} r ON r.id = ra.roleid
                  JOIN {user} u ON u.id = ra.userid
                 WHERE u.deleted = 0
                   AND u.id <> :guestid
                   AND r.shortname $rinsql
              ORDER BY u.lastname ASC, u.firstname ASC";

        $rinparams['guestid'] = (int) ($CFG->siteguest ?? 1);
        $rs = $DB->get_recordset_sql($sql, $rinparams);
        foreach ($rs as $row) {
            $short = (string) $row->roleshortname;
            if (isset($rolemap[$short])) {
                $register($row, $short, $rolemap[$short]['app_role'], $rolemap[$short]['priority']);
            }
        }
        $rs->close();

        // Optional search filter
        $q = strtolower(trim((string) $params['search']));
        $result = [];
        foreach ($staffmap as $entry) {
            if ($q !== '') {
                $haystack = strtolower($entry['fullname'] . ' ' . $entry['email'] . ' ' . $entry['username']);
                if (strpos($haystack, $q) === false) {
                    continue;
                }
            }
            $result[] = [
                'id' => $entry['id'],
                'username' => $entry['username'],
                'email' => $entry['email'],
                'fullname' => $entry['fullname'],
                'department' => $entry['department'],
                'moodle_roles' => implode(', ', array_keys($entry['moodle_roles_set'])),
                'app_role' => $entry['app_role'],
                'suspended' => (bool) $entry['suspended'],
            ];
        }

        usort($result, function ($a, $b) {
            return strcasecmp($a['fullname'], $b['fullname']);
        });

        return $result;
    }

    public static function execute_returns(): external_multiple_structure {
        return new external_multiple_structure(
            new external_single_structure([
                'id' => new external_value(PARAM_INT, 'Moodle user ID'),
                'username' => new external_value(PARAM_TEXT, 'Moodle username'),
                'email' => new external_value(PARAM_TEXT, 'User email address'),
                'fullname' => new external_value(PARAM_TEXT, 'User full name'),
                'department' => new external_value(PARAM_TEXT, 'User department'),
                'moodle_roles' => new external_value(PARAM_TEXT, 'Comma-separated Moodle role shortnames'),
                'app_role' => new external_value(PARAM_TEXT, 'Mapped Question Bank role (admin, teacher, assistant_teacher)'),
                'suspended' => new external_value(PARAM_BOOL, 'Whether the Moodle account is suspended'),
            ])
        );
    }
}

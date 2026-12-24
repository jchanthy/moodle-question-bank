<?php
// This file is part of Moodle - http://moodle.org/

namespace local_qbank_sync\external;

use context_system;
use core_external\external_api;
use core_external\external_function_parameters;
use core_external\external_single_structure;
use core_external\external_value;

defined('MOODLE_INTERNAL') || die();

/**
 * Verify a Moodle staff user's username or email + password using Moodle's core
 * authenticate_user_login() and return their mapped Question Bank role.
 *
 * Only callable by the restricted IDG Question Bank Sync web service token.
 *
 * @package    local_qbank_sync
 */
class verify_credentials extends external_api {

    public static function execute_parameters(): external_function_parameters {
        return new external_function_parameters([
            'identifier' => new external_value(PARAM_RAW_TRIMMED, 'Moodle username or email address'),
            'password' => new external_value(PARAM_RAW, 'User password'),
        ]);
    }

    public static function execute(string $identifier, string $password): array {
        global $DB, $CFG;

        $params = self::validate_parameters(self::execute_parameters(), [
            'identifier' => $identifier,
            'password' => $password,
        ]);

        $sysctx = context_system::instance();
        self::validate_context($sysctx);

        $empty = [
            'authenticated' => false,
            'error' => 'Invalid login credentials.',
            'id' => 0,
            'username' => '',
            'email' => '',
            'fullname' => '',
            'department' => '',
            'moodle_roles' => '',
            'app_role' => '',
        ];

        $ident = trim((string) $params['identifier']);
        $pwd = (string) $params['password'];
        if ($ident === '' || $pwd === '') {
            return $empty;
        }

        // Resolve username if user typed an email address
        $username = $ident;
        if (strpos($ident, '@') !== false) {
            $sql = "SELECT id, username
                      FROM {user}
                     WHERE deleted = 0
                       AND " . $DB->sql_compare_text('LOWER(email)') . " = :email";
            $rec = $DB->get_record_sql($sql, ['email' => strtolower($ident)], IGNORE_MULTIPLE);
            if ($rec && !empty($rec->username)) {
                $username = (string) $rec->username;
            }
        }

        $user = authenticate_user_login($username, $pwd);
        if (!$user || empty($user->id) || !empty($user->deleted) || !empty($user->suspended)) {
            return $empty;
        }

        $uid = (int) $user->id;
        $email = strtolower(trim((string) ($user->email ?? '')));
        if ($email === '') {
            $empty['error'] = 'Your Moodle account does not have an email address configured.';
            return $empty;
        }

        // Determine highest-privilege staff role in Moodle
        $rolesFound = [];
        $appRole = '';
        $priority = 0;

        $siteadminids = array_filter(array_map('intval', explode(',', (string) ($CFG->siteadmins ?? ''))));
        if (in_array($uid, $siteadminids, true)) {
            $rolesFound['siteadmin'] = true;
            $appRole = 'admin';
            $priority = 30;
        }

        $rolemap = [
            'manager' => ['app_role' => 'admin', 'priority' => 30],
            'coursecreator' => ['app_role' => 'admin', 'priority' => 25],
            'editingteacher' => ['app_role' => 'teacher', 'priority' => 20],
            'teacher' => ['app_role' => 'assistant_teacher', 'priority' => 10],
        ];

        $shortnames = array_keys($rolemap);
        list($rinsql, $rinparams) = $DB->get_in_or_equal($shortnames, SQL_PARAMS_NAMED, 'rs');
        $rinparams['uid'] = $uid;

        $sql = "SELECT DISTINCT r.shortname
                  FROM {role_assignments} ra
                  JOIN {role} r ON r.id = ra.roleid
                 WHERE ra.userid = :uid
                   AND r.shortname $rinsql";
        $records = $DB->get_records_sql($sql, $rinparams);
        foreach ($records as $r) {
            $short = (string) $r->shortname;
            if (isset($rolemap[$short])) {
                $rolesFound[$short] = true;
                if ($rolemap[$short]['priority'] > $priority) {
                    $appRole = $rolemap[$short]['app_role'];
                    $priority = $rolemap[$short]['priority'];
                }
            }
        }

        if ($appRole === '') {
            $empty['error'] = 'Access denied: Only Moodle Admins, Teachers, or Teaching Assistants can sign in.';
            return $empty;
        }

        $fullname = trim(fullname($user));
        if ($fullname === '') {
            $fullname = (string) $user->username;
        }

        return [
            'authenticated' => true,
            'error' => '',
            'id' => $uid,
            'username' => (string) $user->username,
            'email' => $email,
            'fullname' => $fullname,
            'department' => trim((string) ($user->department ?? '')),
            'moodle_roles' => implode(', ', array_keys($rolesFound)),
            'app_role' => $appRole,
        ];
    }

    public static function execute_returns(): external_single_structure {
        return new external_single_structure([
            'authenticated' => new external_value(PARAM_BOOL, 'Whether credentials were verified'),
            'error' => new external_value(PARAM_TEXT, 'Error message if authentication failed'),
            'id' => new external_value(PARAM_INT, 'Moodle user ID'),
            'username' => new external_value(PARAM_TEXT, 'Moodle username'),
            'email' => new external_value(PARAM_TEXT, 'User email'),
            'fullname' => new external_value(PARAM_TEXT, 'User full name'),
            'department' => new external_value(PARAM_TEXT, 'User department'),
            'moodle_roles' => new external_value(PARAM_TEXT, 'Comma-separated Moodle roles'),
            'app_role' => new external_value(PARAM_TEXT, 'Mapped Question Bank role'),
        ]);
    }
}

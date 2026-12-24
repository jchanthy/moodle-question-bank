<?php
// This file is part of Moodle - http://moodle.org/

/**
 * External web service definitions for local_qbank_sync (Moodle 5.0+).
 *
 * @package    local_qbank_sync
 * @copyright  2026 CADT - Institute of Digital Governance (IDG)
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

defined('MOODLE_INTERNAL') || die();

$functions = [
    'local_qbank_sync_list_courses' => [
        'classname'     => 'local_qbank_sync\external\list_courses',
        'description'   => 'List courses in Moodle 5.0+ by name so users can select a course without typing an ID.',
        'type'          => 'read',
        'capabilities'  => 'moodle/course:view',
        'services'      => ['idg_qbank_sync'],
    ],
    'local_qbank_sync_list_qbanks' => [
        'classname'     => 'local_qbank_sync\external\list_qbanks',
        'description'   => 'List all mod_qbank Question Bank instances inside a Moodle 5.0+ course.',
        'type'          => 'read',
        'capabilities'  => 'moodle/question:viewall',
        'services'      => ['idg_qbank_sync'],
    ],
    'local_qbank_sync_list_categories' => [
        'classname'     => 'local_qbank_sync\external\list_categories',
        'description'   => 'List question categories inside a Moodle 5.0+ mod_qbank activity (by cmid).',
        'type'          => 'read',
        'capabilities'  => 'moodle/question:viewall',
        'services'      => ['idg_qbank_sync'],
    ],
    'local_qbank_sync_import_xml' => [
        'classname'     => 'local_qbank_sync\external\import_xml',
        'description'   => 'Import Moodle XML questions directly into a Moodle 5.0+ mod_qbank category.',
        'type'          => 'write',
        'capabilities'  => 'moodle/question:add',
        'services'      => ['idg_qbank_sync'],
    ],
    'local_qbank_sync_export_xml' => [
        'classname'     => 'local_qbank_sync\external\export_xml',
        'description'   => 'Export questions from a Moodle 5.0+ mod_qbank category as Moodle XML.',
        'type'          => 'read',
        'capabilities'  => 'moodle/question:viewall',
        'services'      => ['idg_qbank_sync'],
    ],
    'local_qbank_sync_list_staff_users' => [
        'classname'     => 'local_qbank_sync\external\list_staff_users',
        'description'   => 'List Moodle staff users (admins, teachers, TAs) with mapped Question Bank roles.',
        'type'          => 'read',
        'capabilities'  => 'moodle/user:viewdetails',
        'services'      => ['idg_qbank_sync'],
    ],
    'local_qbank_sync_verify_credentials' => [
        'classname'     => 'local_qbank_sync\external\verify_credentials',
        'description'   => 'Verify Moodle staff username/email and password for Question Bank sign-in.',
        'type'          => 'read',
        'capabilities'  => 'moodle/user:viewdetails',
        'services'      => ['idg_qbank_sync'],
    ],
];

$services = [
    'IDG Question Bank Sync' => [
        'functions'          => [
            'local_qbank_sync_list_courses',
            'local_qbank_sync_list_qbanks',
            'local_qbank_sync_list_categories',
            'local_qbank_sync_import_xml',
            'local_qbank_sync_export_xml',
            'local_qbank_sync_list_staff_users',
            'local_qbank_sync_verify_credentials',
        ],
        'restrictedusers'    => 1,
        'enabled'            => 1,
        'shortname'          => 'idg_qbank_sync',
        'downloadfiles'      => 0,
        'uploadfiles'        => 0,
    ],
];

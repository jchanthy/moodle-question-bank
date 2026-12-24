<?php
// This file is part of Moodle - http://moodle.org/
//
// Moodle is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

/**
 * Version metadata for local_qbank_sync (Moodle 5.0+ mod_qbank sync bridge).
 *
 * @package    local_qbank_sync
 * @copyright  2026 CADT - Institute of Digital Governance (IDG)
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

defined('MOODLE_INTERNAL') || die();

$plugin->component = 'local_qbank_sync';
$plugin->version   = 2026122402;
$plugin->requires  = 2025041400; // Moodle 5.0+ (mod_qbank module contexts & core_external).
$plugin->maturity  = MATURITY_STABLE;
$plugin->release   = '1.2.0 (Moodle 5.0+)';

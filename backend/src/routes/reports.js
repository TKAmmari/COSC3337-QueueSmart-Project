// Reporting routes (final project). Advisors (administrators) only.
//   GET /api/reports?from=2026-11-01&to=2026-11-30&service=s1   -> the whole report as JSON
//   GET /api/reports/users.csv?from=...                         -> one part as a CSV download
//       (users, services, usage, daily, visits)
const express = require('express');
const { buildReport, exportCsv } = require('../modules/reports');
const { requireLogin, requireRole } = require('../middleware/auth');

const router = express.Router();
router.use(requireLogin, requireRole('admin'));

router.get('/', (req, res) => {
  res.json({ report: buildReport(req.query, req.user) });
});

router.get('/:type.csv', (req, res) => {
  const { filename, csv } = exportCsv(req.params.type, req.query, req.user);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(`﻿${csv}`); // the BOM makes Excel read names with accents correctly
});

module.exports = router;

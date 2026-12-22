import { jsPDF } from 'jspdf';
import { getDailyGrid, computeCycle, dateKeyInTz, hasSufficientCycleHistory } from './hosEngine';
import { labelForIana } from './timezones';
import { claimsOnDate, basisLabel } from './agriculturalClaims';

const STATUS_ROWS = ['OFF_DUTY', 'SLEEPER_BERTH', 'DRIVING', 'ON_DUTY'];
const STATUS_LABELS = {
  OFF_DUTY: 'OFF DUTY',
  SLEEPER_BERTH: 'SLEEPER BERTH',
  DRIVING: 'DRIVING',
  ON_DUTY: 'ON DUTY — NOT DRIVING',
};
const STATUS_COLORS = {
  OFF_DUTY: [120, 120, 120],
  SLEEPER_BERTH: [124, 58, 237],
  DRIVING: [37, 99, 235],
  ON_DUTY: [234, 88, 12],
};

const DVIR_CATS = [
  'Brakes', 'Steering', 'Tires', 'Wheels/Rims', 'Lights/Reflectors', 'Horn',
  'Windshield/Wipers', 'Mirrors', 'Coupling Devices / Fifth Wheel', 'Suspension',
  'Air System', 'Emergency Equipment', 'Trailer', 'Other',
];
const REPAIR_LABEL = {
  none: '',
  corrected: 'Corrected',
  not_required: 'Correction not required for safe operation',
  pending: 'Repair pending — vehicle should not be operated if unsafe',
};

// ---------------------------------------------------------------------------
// RODS — one daily page. Original LogbookAI layout styled after a traditional
// FMCSA paper driver's daily log. The 24-hour graph is the visual focus; HOS
// engine diagnostics live in a separate clean recap below the log.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// DAY-SCOPED required log fields (49 CFR 395.8). Exported so what the export
// prints can be verified directly instead of inferred from a rendered PDF.
// Every value comes from events recorded ON THIS LOG DATE, newest first, and a
// required value that was never recorded is reported as MISSING_FIELD — never
// invented, estimated, or borrowed from another day.
// ---------------------------------------------------------------------------
export const MISSING_FIELD = 'Missing — driver action required';

export function resolveLogDayFields({ events, dateStr, timezone, dailySummary }) {
  const ds = dailySummary || {};
  const dayEvents = (events || [])
    .filter((e) => e && e.start_timestamp && dateKeyInTz(new Date(e.start_timestamp), timezone) === dateStr)
    .sort((a, b) => new Date(b.start_timestamp) - new Date(a.start_timestamp));
  const firstRecorded = (field) => {
    for (const e of dayEvents) {
      const v = e[field];
      if (v != null && String(v).trim() !== '') return String(v).trim();
    }
    return '';
  };
  const trailers = [...new Set(dayEvents.map((e) => e.trailer_numbers).filter(Boolean).map((v) => String(v).trim()))].join(', ');
  // Prefer the recorded BOL field; fall back to the legacy remark convention for
  // logs written before that field existed.
  const bol = firstRecorded('bill_of_lading_number')
    || [...new Set(dayEvents.map((e) => e.remark).filter((r) => /bol|ship|commod/i.test(r || '')))].slice(0, 1)[0]
    || '';
  return {
    dayEventCount: dayEvents.length,
    tractor: firstRecorded('tractor_number') || MISSING_FIELD,
    trailer: trailers || MISSING_FIELD,
    bol: bol || MISSING_FIELD,
    totalMiles: ds.miles != null && Number.isFinite(Number(ds.miles)) ? String(Math.round(Number(ds.miles))) : MISSING_FIELD,
    // Odometer readings are supplemental: shown only when the driver entered them.
    beginOdometer: ds.begin_odometer != null && Number.isFinite(ds.begin_odometer) ? String(ds.begin_odometer) : null,
    endOdometer: ds.end_odometer != null && Number.isFinite(ds.end_odometer) ? String(ds.end_odometer) : null,
  };
}

// The recap line the export prints, from the SAME engine cycle the screens read.
export function recapSummaryLine(cycle, historyComplete) {
  if (!historyComplete) {
    return 'Cycle balance unverified - prior duty history required. Per-day On Duty totals above are recorded values only.';
  }
  return `Used ${cycle.cycleUsedHours.toFixed(2)} hr · Available ${cycle.cycleRemainingHours.toFixed(2)} hr · Back tomorrow ${cycle.returningTomorrowHours.toFixed(2)} hr`;
}

function drawDay(doc, driver, carrier, events, dateStr, timezone, certification, isFirst, cycleType, dailySummary, claims) {
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const M = 7; // margin
  const PW = W - 2 * M;
  if (!isFirst) doc.addPage();
  let y = M;

  const grid = getDailyGrid(events, dateStr, timezone);
  // Evaluate the log day at ITS OWN end — one millisecond before the next local
  // midnight, so the local date key (and therefore the 7/8-day cycle window)
  // stays on this log date — or as of now for the current day (verified through
  // the last record on a manual-mode day, never as a completed day against
  // midnight, which invalidated the recap the moment the last record ended).
  const evalInstant = grid.isCurrent ? new Date() : new Date(grid.dayEnd.getTime() - 1);
  // Same sufficiency gate the screens use, so an export never asserts a cycle
  // balance the recorded history cannot support.
  const historyComplete = hasSufficientCycleHistory(events, cycleType, driver?.entered_prior_history, timezone, evalInstant);
  const cycle = computeCycle(events, cycleType, timezone, evalInstant);

  // --- Title bar ---
  doc.setFontSize(15); doc.setFont(undefined, 'bold');
  doc.text("Driver's Record of Duty Status", M, y + 4.5);
  doc.setFontSize(7); doc.setFont(undefined, 'normal');
  doc.setTextColor(110);
  doc.text(`LogbookAI · NOT an ELD · Log timezone: ${labelForIana(timezone)}`, W - M, y + 4.5, { align: 'right' });
  doc.setTextColor(0);
  doc.setLineWidth(0.3); doc.line(M, y + 6, W - M, y + 6);
  y += 8;

  // --- Header grid ---
  // Block 1: 8 identity fields in 4 columns x 2 rows (no license/plate).
  // Block 2 (mileage strip): Total Miles + Beg./End. Odometer ONLY when entered
  // + Shipping/BOL, sized to fill the full width so an absent optional odometer
  // never leaves an empty box on the export.
  //
  // Everything here is DAY-SCOPED: the tractor/trailer/BOL actually recorded on
  // THIS log date, newest record first. The tractor previously came from
  // `events.flatMap(...).slice(-1)[0]` over the whole newest-first event list,
  // i.e. the OLDEST event on record — so the export could print a unit number
  // from weeks ago, or nothing when only recent events carried one. A required
  // value that was never recorded prints as missing; the export never invents
  // or estimates a unit number, mileage or shipping document.
  const ds = dailySummary || {};
  const dayFields = resolveLogDayFields({ events, dateStr, timezone, dailySummary: ds });
  const identityFields = [
    ['Driver', driver?.legal_name || ''],
    ['Date', dateStr],
    ['Carrier', carrier?.carrier_name || ''],
    ['USDOT', carrier?.usdot_number || ''],
    ['Home Terminal', carrier?.home_terminal_address || ''],
    ['Main Office', carrier?.main_office_address || ''],
    ['Tractor / Unit #', dayFields.tractor],
    ['Trailer #', dayFields.trailer],
  ];
  const mileageFields = [['Total Miles', dayFields.totalMiles]];
  if (dayFields.beginOdometer != null) mileageFields.push(['Beg. Odometer', dayFields.beginOdometer]);
  if (dayFields.endOdometer != null) mileageFields.push(['End. Odometer', dayFields.endOdometer]);
  mileageFields.push(['Shipping / BOL', dayFields.bol]);

  const drawFieldGrid = (fields, x0, y0, w, cols, rh) => {
    const colW = w / cols;
    const rowsN = Math.ceil(fields.length / cols);
    const h = rowsN * rh;
    doc.setLineWidth(0.2); doc.rect(x0, y0, w, h);
    for (let c = 1; c < cols; c++) doc.line(x0 + c * colW, y0, x0 + c * colW, y0 + h);
    for (let r = 1; r < rowsN; r++) doc.line(x0, y0 + r * rh, x0 + w, y0 + r * rh);
    doc.setFontSize(6.5);
    fields.forEach((f, i) => {
      const c = i % cols, r = Math.floor(i / cols);
      const x = x0 + c * colW + 1.5, yy = y0 + r * rh;
      doc.setFont(undefined, 'bold'); doc.text(String(f[0]).toUpperCase(), x, yy + 2.6);
      doc.setFont(undefined, 'normal');
      doc.text(doc.splitTextToSize(String(f[1] || ''), colW - 3), x, yy + 5.0);
    });
    return h;
  };
  const hdrRowH = 7;
  const idH = drawFieldGrid(identityFields, M, y, PW, 4, hdrRowH);
  y += idH + 1.5;
  // Taller row: a "Missing — driver action required" value wraps to two lines
  // and must stay inside its cell.
  const milH = drawFieldGrid(mileageFields, M, y, PW, mileageFields.length, 10);
  y += milH + 2.5;

  // --- 24-hour graph (main focus) ---
  // Fixed sufficient label column so "ON DUTY — NOT DRIVING" never overlaps the
  // plotted graph; the graph begins AFTER the label area.
  const labelW = 40, totalsW = 16;
  const graphLeft = M + labelW;
  const graphW = PW - labelW - totalsW;
  const axisH = 5.5;
  const rowH = 15;
  const graphTop = y + axisH;
  const graphH = 4 * rowH;

  // time axis labels + quarter ticks
  doc.setFontSize(6);
  for (let h = 0; h <= 24; h++) {
    const x = graphLeft + (h / 24) * graphW;
    const label = (h === 0 || h === 24) ? 'MID/12' : (h === 12 ? 'NOON/12' : String(h % 12 === 0 ? 12 : h % 12));
    doc.text(label, x, y + 3.2, { align: 'center' });
    doc.setLineWidth(0.2); doc.line(x, graphTop - 1.2, x, graphTop);
  }
  for (let q = 0; q <= 96; q++) {
    if (q % 4 === 0) continue; // hour ticks drawn above
    const x = graphLeft + (q / 96) * graphW;
    doc.setLineWidth(0.1); doc.line(x, graphTop - 0.8, x, graphTop);
  }

  // rows: label + light fill segments + totals
  STATUS_ROWS.forEach((s, i) => {
    const ry = graphTop + i * rowH;
    doc.setLineWidth(0.2);
    doc.rect(M, ry, labelW, rowH);           // label cell
    doc.rect(graphLeft, ry, graphW, rowH);    // graph cell (graph begins AFTER label area)
    doc.rect(M + labelW + graphW, ry, totalsW, rowH); // totals cell
    doc.setFontSize(7); doc.setFont(undefined, 'bold');
    doc.text(STATUS_LABELS[s], M + 2, ry + rowH / 2, { baseline: 'middle', maxWidth: labelW - 3 });
    doc.setFont(undefined, 'normal');
    doc.setFontSize(7);
    // light fill for segments (lightened color so the stepped line stays visible)
    const [r, g, b] = STATUS_COLORS[s];
    const lr = Math.round(r + (255 - r) * 0.82), lg = Math.round(g + (255 - g) * 0.82), lb = Math.round(b + (255 - b) * 0.82);
    doc.setFillColor(lr, lg, lb);
    for (const seg of grid.rows[s]) {
      const x1 = graphLeft + (seg.startHour / 24) * graphW;
      const x2 = graphLeft + (seg.endHour / 24) * graphW;
      doc.rect(x1, ry + 1, Math.max(0.4, x2 - x1), rowH - 2, 'F');
    }
    doc.setTextColor(0);
    const tv = Number.isFinite(grid.totals[s]) ? grid.totals[s] : 0;
    doc.text(`${tv.toFixed(2)}`, M + labelW + graphW + totalsW / 2, ry + rowH / 2, { align: 'center', baseline: 'middle' });
  });
  // graph outline
  doc.setLineWidth(0.3); doc.rect(graphLeft, graphTop, graphW, graphH);

  // stepped duty-status line
  const allSegs = [];
  STATUS_ROWS.forEach((status, i) => grid.rows[status].forEach(s => allSegs.push({ ...s, status, rowIdx: i })));
  allSegs.sort((a, b) => a.startHour - b.startHour);
  const xFor = (h) => graphLeft + (h / 24) * graphW;
  const cyFor = (i) => graphTop + i * rowH + rowH / 2;
  let prevX = null, prevY = null;
  doc.setLineWidth(1.0); doc.setDrawColor(20, 20, 20);
  allSegs.forEach((s) => {
    const x1 = xFor(s.startHour), x2 = xFor(s.endHour), yy = cyFor(s.rowIdx);
    if (prevX !== null) doc.line(prevX, prevY, x1, prevY);
    if (prevY !== null) doc.line(x1, prevY, x1, yy);
    doc.line(x1, yy, x2, yy);
    prevX = x2; prevY = yy;
  });
  y = graphTop + graphH + 3;

  // totals line (NaN-guarded; for a complete day the four totals sum to 24h)
  doc.setFontSize(7.5); doc.setFont(undefined, 'bold');
  doc.text(`Total Hours:`, M, y + 1);
  doc.setFont(undefined, 'normal');
  const safe = (v) => (Number.isFinite(v) ? v.toFixed(2) : '0.00');
  doc.text(`Off ${safe(grid.totals.OFF_DUTY)} · Sleeper ${safe(grid.totals.SLEEPER_BERTH)} · Driving ${safe(grid.totals.DRIVING)} · On Duty ${safe(grid.totals.ON_DUTY)} = ${safe(grid.totalHours)}`, M + 20, y + 1);
  y += 4.5;

  // --- Remarks / location timeline ---
  doc.setFontSize(8); doc.setFont(undefined, 'bold');
  doc.text('Remarks / Location', M, y + 1); doc.setFont(undefined, 'normal');
  doc.setLineWidth(0.2); doc.line(M, y + 2.2, W - M, y + 2.2);
  y += 4.5;
  doc.setFontSize(6.8);
  const remLimit = Math.min(grid.remarks.length, Math.floor((H - M - 46 - y) / 3.4));
  grid.remarks.slice(0, remLimit).forEach((r) => {
    const t = r.time.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: timezone });
    const line = `${t}  —  ${STATUS_LABELS[r.status]}${r.remark ? ' — ' + r.remark : ''}  —  ${[r.city, r.state].filter(Boolean).join(', ')}`;
    doc.text(doc.splitTextToSize(line, PW), M, y);
    y += 3.4;
  });

  // --- Agricultural operation claims (49 CFR 395.1(k)) — DRIVER-CLAIMED,
  // NOT VERIFIED. Only drawn for days a claim touches; days without claims
  // keep the existing output byte-identical. States plainly that affected
  // HOS calculations are unavailable — never exemption-adjusted values and
  // never a claim of verification. ---
  const dayClaims = claimsOnDate(claims || [], dateStr, timezone).slice(0, 2);
  if (dayClaims.length) {
    y += 3;
    doc.setFontSize(8); doc.setFont(undefined, 'bold');
    doc.text('AGRICULTURAL OPERATION CLAIM (49 CFR 395.1(k)) - DRIVER-CLAIMED, NOT VERIFIED', M, y + 1);
    doc.setLineWidth(0.2); doc.line(M, y + 2.2, W - M, y + 2.2);
    y += 5.5;
    doc.setFontSize(6.8); doc.setFont(undefined, 'normal');
    dayClaims.forEach((c) => {
      const s = c.start_timestamp ? new Date(c.start_timestamp).toLocaleString('en-US', { timeZone: timezone }) : '';
      const e = c.end_timestamp ? new Date(c.end_timestamp).toLocaleString('en-US', { timeZone: timezone })
        : (c.ended_at ? new Date(c.ended_at).toLocaleString('en-US', { timeZone: timezone }) : 'open (in progress)');
      const lines = [
        `Basis: ${basisLabel(c.basis)}   Commodity/Livestock: ${c.commodity_or_livestock || 'n/a'}`,
        `Interval (log timezone): ${s} to ${e}`,
        `Source (Driver attested): ${[c.source_city, c.source_state].filter(Boolean).join(', ') || 'n/a'}`
          + (c.destination_city ? `   Final destination (Driver attested): ${[c.destination_city, c.destination_state].filter(Boolean).join(', ')}` : ''),
        c.trip_facts ? `Trip facts (Driver attested): ${c.trip_facts}` : '',
        (c.unresolved_facts || []).map(u => `Unresolved: ${u.message}`).join(' | '),
        c.confirmed_at ? `Driver confirmation recorded: ${new Date(c.confirmed_at).toLocaleString('en-US', { timeZone: timezone })}` : '',
        'Note: HOS calculations for the clocks this claim affects are UNAVAILABLE - agricultural HOS calculations are disabled pending resolution of the 14-hour transition rules. No exemption-adjusted values are reported and no entry above is verified by LogbookAI.',
      ].filter(Boolean);
      lines.forEach((line) => {
        doc.text(doc.splitTextToSize(line, PW), M, y);
        y += 3.2;
      });
      y += 1.5;
    });
  }

  // --- HOS recap (49 CFR 395.8) — the 60/7 or 70/8 rolling recap the paper
  // log carries. Drawn from the SAME engine result the app shows, so the export
  // and the Inspection screen can never disagree. When the recorded history
  // cannot support a balance it prints as unverified instead of a number. ---
  const recapH = 21;
  const certH = 18;
  const recapTop = Math.max(y + 3, H - M - certH - recapH);
  doc.setLineWidth(0.2); doc.rect(M, recapTop, PW, recapH);
  doc.setFontSize(7.5); doc.setFont(undefined, 'bold');
  doc.text(`${cycle.cycleLimit}-Hour / ${cycle.cycleDays}-Day Recap`, M + 2, recapTop + 4);
  doc.setFont(undefined, 'normal');
  const recapDays = Array.isArray(cycle.dailyTotals) ? cycle.dailyTotals : [];
  const recapCellW = (PW - 4) / Math.max(1, recapDays.length);
  doc.setFontSize(6);
  recapDays.forEach((d, i) => {
    const cx = M + 2 + i * recapCellW + recapCellW / 2;
    doc.text(`${d.date.slice(5, 7)}/${d.date.slice(8, 10)}`, cx, recapTop + 8, { align: 'center' });
    doc.text(d.onDutyHours.toFixed(2), cx, recapTop + 12, { align: 'center' });
  });
  doc.setFontSize(6.5);
  doc.text(recapSummaryLine(cycle, historyComplete), M + 2, recapTop + 16);
  if (historyComplete && cycle.restartApplied && cycle.restartEnd) {
    doc.text(`34-hour restart applied - qualifying rest completed ${new Date(cycle.restartEnd).toLocaleString('en-US', { timeZone: timezone })}`, M + 2, recapTop + 19);
  }

  // --- Certification ---
  let cy = Math.max(recapTop + recapH + 2, H - 18);
  doc.setLineWidth(0.2); doc.line(M, cy, W - M, cy);
  doc.setFontSize(7.5);
  doc.setFont(undefined, 'bold'); doc.text('Driver Certification:', M, cy + 4); doc.setFont(undefined, 'normal');
  doc.text('I certify that the entries in this log are true and correct.', M + 30, cy + 4);
  if (certification) {
    doc.text(`Signed: ${certification.signature_name || ''}   ·   ${new Date(certification.certified_at).toLocaleString()}`, M, cy + 8);
    if (certification.signature_data && certification.signature_type === 'drawn') {
      try { doc.addImage(certification.signature_data, 'PNG', M + 60, cy - 1, 42, 9); } catch (e) {}
    }
  } else {
    doc.setTextColor(150); doc.text('Uncertified', M, cy + 8); doc.setTextColor(0);
  }
}

export function generateLogsPdf(driver, carrier, events, dateStrs, timezone, certifications, cycleType, options = {}) {
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const dsByDate = new Map((options.dailySummaries || []).map(d => [d.log_date, d]));
  dateStrs.forEach((dateStr, i) => {
    const cert = certifications.find(c => c.log_date === dateStr && !c.is_superseded);
    // The cycle/recap for each day is computed INSIDE drawDay, at that log
    // date's own evaluation instant — a fixed local-noon Date here evaluated
    // the wrong day's window for any timezone offset that crossed midnight.
    drawDay(doc, driver, carrier, events, dateStr, timezone, cert, i === 0, cycleType, dsByDate.get(dateStr), options.claims);
  });

  if (options.includeDvir && options.dvirs && options.dvirs.length) {
    const inRange = options.dvirs.filter(d => dateStrs.includes(d.log_date));
    if (inRange.length) inRange.forEach(d => drawDvirPage(doc, driver, d));
  }
  if (options.includeDocs && options.documents && options.documents.length) {
    const inRange = options.documents.filter(d => dateStrs.includes(d.log_date));
    if (inRange.length) drawDocsAppendix(doc, inRange);
  }
  return doc;
}

// ---------------------------------------------------------------------------
// DVIR — clean printable inspection report, no overlapping text.
// ---------------------------------------------------------------------------
function drawDvirPage(doc, driver, d) {
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const M = 9, PW = W - 2 * M;
  doc.addPage();
  let y = M;

  doc.setFontSize(15); doc.setFont(undefined, 'bold');
  doc.text('Driver Vehicle Inspection Report (DVIR)', M, y + 4.5);
  doc.setFontSize(7); doc.setFont(undefined, 'normal'); doc.setTextColor(110);
  doc.text('LogbookAI · NOT an ELD', W - M, y + 4.5, { align: 'right' });
  doc.setTextColor(0);
  doc.setLineWidth(0.3); doc.line(M, y + 6, W - M, y + 6);
  y += 10;

  // header grid: Driver / Date / Tractor / Trailer — each labelled, no overlap
  const hdrH = 20, cols = 2, colW = PW / cols;
  doc.setLineWidth(0.2); doc.rect(M, y, PW, hdrH);
  doc.line(M + colW, y, M + colW, y + hdrH); doc.line(M, y + hdrH / 2, M + PW, y + hdrH / 2);
  const cell = (label, value, x, yy) => {
    doc.setFontSize(6.5); doc.setFont(undefined, 'bold');
    doc.text(String(label).toUpperCase(), x + 2, yy + 3);
    doc.setFont(undefined, 'normal'); doc.setFontSize(9);
    doc.text(doc.splitTextToSize(String(value || ''), colW - 6), x + 2, yy + 8);
  };
  cell('Driver', driver?.legal_name || '', M, y);
  cell('Date', d.log_date || '', M + colW, y);
  cell('Tractor / Unit #', d.tractor_number || '', M, y + hdrH / 2);
  cell('Trailer #', d.trailer_numbers || '', M + colW, y + hdrH / 2);
  y += hdrH + 5;

  // inspection result with drawn checkboxes
  doc.setFontSize(9.5); doc.setFont(undefined, 'bold');
  doc.text('Inspection Result', M, y); doc.setFont(undefined, 'normal');
  y += 6;
  const drawCheck = (x, yy, checked) => {
    doc.setLineWidth(0.3); doc.rect(x, yy - 3.2, 3.5, 3.5);
    if (checked) { doc.setLineWidth(0.6); doc.line(x + 0.6, yy - 1.4, x + 1.6, yy - 2.6); doc.line(x + 1.6, yy - 2.6, x + 3, yy - 0.6); }
    doc.setLineWidth(0.2);
  };
  drawCheck(M, y, d.inspection_result === 'no_defects');
  doc.setFontSize(8.5); doc.text('No defects or deficiencies discovered/reported', M + 5, y);
  y += 6;
  drawCheck(M, y, d.inspection_result === 'defects');
  doc.text('Defects or deficiencies discovered/reported', M + 5, y);
  y += 8;

  if (d.inspection_result === 'defects') {
    doc.setFontSize(9.5); doc.setFont(undefined, 'bold');
    doc.text('Affected Items', M, y); doc.setFont(undefined, 'normal');
    y += 5;
    doc.setFontSize(7.5);
    const half = PW / 2;
    DVIR_CATS.forEach((c, i) => {
      const col = i % 2, row = Math.floor(i / 2);
      const x = M + col * half, yy = y + row * 5.2;
      drawCheck(x, yy, (d.defect_categories || []).includes(c));
      doc.text(c, x + 5, yy);
    });
    y += Math.ceil(DVIR_CATS.length / 2) * 5.2 + 3;

    doc.setFontSize(9.5); doc.setFont(undefined, 'bold');
    doc.text('Description', M, y); doc.setFont(undefined, 'normal');
    y += 5;
    doc.setLineWidth(0.2); doc.rect(M, y, PW, 16);
    doc.setFontSize(8); doc.text(doc.splitTextToSize(d.defect_description || '', PW - 4), M + 2, y + 5);
    y += 19;

    doc.setFontSize(9.5); doc.setFont(undefined, 'bold');
    doc.text('Repair Status', M, y); doc.setFont(undefined, 'normal');
    y += 6;
    doc.setFontSize(8.5);
    [['corrected', 'Corrected'], ['not_required', 'Correction not required for safe operation'], ['pending', 'Repair pending — vehicle should not be operated if unsafe']].forEach(([v, l]) => {
      drawCheck(M, y, d.repair_status === v);
      doc.text(l, M + 5, y);
      y += 5.5;
    });
    y += 2;
    if (d.repair_notes) {
      doc.setFontSize(8); doc.text(doc.splitTextToSize('Repair / Correction Notes: ' + d.repair_notes, PW), M, y);
      y += 8;
    }
  }

  // signatures — driver + optional mechanic, no overlap
  let sy = Math.max(y + 4, H - 30);
  doc.setLineWidth(0.2); doc.line(M, sy, W - M, sy);
  sy += 5;
  doc.setFontSize(8);
  const halfW = PW / 2;
  // driver
  doc.setFont(undefined, 'bold'); doc.text('Driver Signature', M, sy); doc.setFont(undefined, 'normal');
  doc.setLineWidth(0.2); doc.line(M, sy + 9, M + halfW - 10, sy + 9);
  if (d.driver_signature_data && String(d.driver_signature_data).startsWith('data:image')) {
    try { doc.addImage(d.driver_signature_data, 'PNG', M, sy - 1, 50, 9); } catch (e) {}
  } else {
    doc.text(d.driver_signature_name || '', M + 2, sy + 8);
  }
  doc.setFontSize(7); doc.text(`Date/time: ${new Date(d.driver_signed_at || Date.now()).toLocaleString()}`, M, sy + 13);
  // mechanic
  doc.setFontSize(8); doc.setFont(undefined, 'bold'); doc.text('Mechanic / Carrier Certification (optional)', M + halfW, sy); doc.setFont(undefined, 'normal');
  doc.setLineWidth(0.2); doc.line(M + halfW, sy + 9, W - M, sy + 9);
  if (d.mechanic_signature_data && String(d.mechanic_signature_data).startsWith('data:image')) {
    try { doc.addImage(d.mechanic_signature_data, 'PNG', M + halfW, sy - 1, 50, 9); } catch (e) {}
  } else {
    doc.text(d.mechanic_signature_name || '', M + halfW + 2, sy + 8);
  }
  doc.setFontSize(7); doc.text(`Date/time: ${d.mechanic_signed_at ? new Date(d.mechanic_signed_at).toLocaleString() : ''}`, M + halfW, sy + 13);
}

function drawDocsAppendix(doc, documents) {
  const W = doc.internal.pageSize.getWidth();
  const M = 9, PW = W - 2 * M;
  doc.addPage();
  let y = M;
  doc.setFontSize(13); doc.setFont(undefined, 'bold');
  doc.text('Supporting Documents', M, y + 4);
  doc.setFontSize(9); doc.setFont(undefined, 'normal');
  y += 10;
  doc.setFontSize(8);
  doc.text('Date', M, y); doc.text('Category', M + 32, y); doc.text('Description', M + 82, y);
  y += 4;
  doc.setLineWidth(0.2); doc.line(M, y, W - M, y); y += 4;
  documents.forEach((d) => {
    doc.text(String(d.log_date || ''), M, y, { maxWidth: 30 });
    doc.text(String(d.category || ''), M + 32, y, { maxWidth: 48 });
    doc.text(String(d.description || ''), M + 82, y, { maxWidth: PW - 82 });
    y += 5;
  });
}
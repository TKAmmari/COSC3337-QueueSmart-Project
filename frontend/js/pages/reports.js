/* Reports (final project, advisors only).
 * Pick a date range and a service, then see users and their queue history, service
 * activity, and usage statistics. Each table downloads as CSV, "Summary PDF" exports
 * a server-generated PDF, and "Print / Save as PDF" prints the whole report (the print
 * styles hide the sidebar and buttons). */
(function () {
  const shell = QS.shell.mount({ role: 'admin', title: 'Reports', active: 'reports.html' });
  if (!shell) return;
  const { main } = shell;
  const { esc, date, time } = QS.fmt;
  const VISIT_ROWS = 50; // the page shows the newest 50 visits; the CSV has all of them
  const WALK_IN_ROWS = 25; // every registered student, plus the 25 most frequent walk-ins (CSV has all)

  const pad = n => String(n).padStart(2, '0');
  const day = t => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const prettyDay = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); };
  const hour = h => (h === null ? '—' : new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' }));
  const outcome = o => `<span class="oc oc-${o.replace(' ', '-')}">${esc(o[0].toUpperCase() + o.slice(1))}</span>`;

  let filters = { from: day(Date.now() - 29 * 864e5), to: day(Date.now()), service: 'all' };

  const csvButton = (type, label) => `<button class="btn btn-ghost btn-sm" type="button" data-csv="${type}">${label || 'Download CSV'}</button>`;

  function render() {
    const services = QS.store.getServices();
    let report = null, error = '';
    try { report = QS.store.getReport(filters); } catch (e) { error = e.message; }

    main.innerHTML = `
      <section class="panel no-print">
        <form id="report-form" class="report-filters" novalidate>
          <div class="field"><label for="from">From</label><input class="input" type="date" id="from" name="from" value="${esc(filters.from)}" max="${day(Date.now())}" required></div>
          <div class="field"><label for="to">To</label><input class="input" type="date" id="to" name="to" value="${esc(filters.to)}" max="${day(Date.now())}" required></div>
          <div class="field"><label for="service">Service</label>
            <select class="input" id="service" name="service">
              <option value="all">All services</option>
              ${services.map(s => `<option value="${s.id}" ${filters.service === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
            </select></div>
          <button class="btn btn-primary" type="submit">Generate report</button>
        </form>
        ${error ? `<div class="alert alert-error" role="alert" style="margin:14px 0 0">${esc(error)}</div>` : ''}
      </section>
      ${report ? reportHtml(report) : ''}`;

    main.querySelector('#report-form').addEventListener('submit', ev => {
      ev.preventDefault();
      const form = new FormData(ev.target);
      filters = { from: form.get('from'), to: form.get('to'), service: form.get('service') };
      render();
    });
    main.querySelectorAll('[data-csv]').forEach(b => b.addEventListener('click', () => {
      b.disabled = true;
      QS.store.downloadReport(b.dataset.csv, filters)
        .then(name => QS.ui.toast(`Downloaded ${name}`, 'success'))
        .catch(e => QS.ui.toast(e.message, 'error'))
        .finally(() => { b.disabled = false; });
    }));
    const pdf = main.querySelector('[data-pdf]');
    if (pdf) pdf.addEventListener('click', () => {
      pdf.disabled = true;
      QS.store.downloadPdfReport(filters)
        .then(name => QS.ui.toast(`Downloaded ${name}`, 'success'))
        .catch(e => QS.ui.toast(e.message, 'error'))
        .finally(() => { pdf.disabled = false; });
    });
    const print = main.querySelector('[data-print]');
    if (print) print.addEventListener('click', () => window.print());
  }

  function reportHtml(r) {
    const u = r.usage;
    const maxDay = Math.max(1, ...u.byDay.map(d => d.served));
    const shownUsers = r.users.filter(x => x.type === 'Registered').concat(r.users.filter(x => x.type !== 'Registered').slice(0, WALK_IN_ROWS));
    return `
      <p class="report-head">QueueSmart report · ${prettyDay(r.filters.from)} to ${prettyDay(r.filters.to)} · ${esc(r.filters.serviceName)} ·
        generated ${date(r.generatedAt)} ${time(r.generatedAt)} by ${esc(r.generatedBy)}</p>

      <section class="report-section">
        <div class="panel-head">
          <h2>Queue usage · ${prettyDay(r.filters.from)} – ${prettyDay(r.filters.to)} · ${esc(r.filters.serviceName)}</h2>
          <div class="btn-row no-print">${csvButton('usage', 'Summary CSV')}${csvButton('daily', 'Daily CSV')}
            <button class="btn btn-ghost btn-sm" type="button" data-pdf>Summary PDF</button>
            <button class="btn btn-primary btn-sm" type="button" data-print>Print / Save as PDF</button></div>
        </div>
        <dl class="stats stats-6">
          <div><dt>Students served</dt><dd>${u.served}</dd></div>
          <div><dt>Total visits</dt><dd>${u.visits}</dd></div>
          <div><dt>Average wait</dt><dd>${u.avgWait} min</dd></div>
          <div><dt>Longest wait</dt><dd>${u.maxWait} min</dd></div>
          <div><dt>No-show rate</dt><dd>${u.noShowRate}%</dd></div>
          <div><dt>Busiest hour</dt><dd>${hour(u.busiestHour)}</dd></div>
        </dl>
        <p class="small muted">${u.uniqueStudents} different students · ${u.completionRate}% of visits completed · ${u.leftOrCanceled} left or canceled · ${u.servedPerDay} served per active day</p>
      </section>

      <section class="panel report-section">
        <div class="panel-head"><h2>Daily activity</h2></div>
        ${u.byDay.length ? `<div class="table-wrap"><table>
          <thead><tr><th scope="col">Date</th><th scope="col">Served</th><th scope="col">Visits</th><th scope="col">No-shows</th><th scope="col">Average wait</th></tr></thead>
          <tbody>${u.byDay.slice().reverse().map(d => `<tr>
            <td>${prettyDay(d.date)}</td>
            <td class="num">${d.served}<span class="day-bar" aria-hidden="true"><i style="width:${(d.served / maxDay) * 100}%"></i></span></td>
            <td class="num">${d.visits}</td><td class="num">${d.noShows}</td><td class="num">${d.avgWait} min</td></tr>`).join('')}</tbody>
        </table></div>` : '<p class="muted">No visits in this period.</p>'}
      </section>

      <section class="panel report-section">
        <div class="panel-head"><h2>Services and queue activity</h2><div class="btn-row no-print">${csvButton('services')}</div></div>
        <div class="table-wrap"><table>
          <thead><tr><th scope="col">Service</th><th scope="col">Status</th><th scope="col">Session length</th><th scope="col">Waiting now</th><th scope="col">Served</th><th scope="col">No-shows</th><th scope="col">Left / canceled</th><th scope="col">Avg wait</th><th scope="col">Longest</th></tr></thead>
          <tbody>${r.services.map(s => `<tr>
            <td><strong>${esc(s.name)}</strong><span class="sub">${esc(s.priority)} priority · ${s.advisors} ${s.advisors === 1 ? 'advisor' : 'advisors'}</span></td>
            <td><span class="pill ${s.status === 'Open' ? 'st-open' : 'st-closed'}">${s.status}</span></td>
            <td class="num">${s.learnedLength} min<span class="sub">posted ${s.postedLength} min${s.learnedFrom ? ` · learned from ${s.learnedFrom}` : ' · no history yet'}</span></td>
            <td class="num">${s.waitingNow}</td><td class="num">${s.served}</td><td class="num">${s.noShows}</td>
            <td class="num">${s.leftOrCanceled}</td><td class="num">${s.avgWait} min</td><td class="num">${s.maxWait} min</td></tr>`).join('')}</tbody>
        </table></div>
      </section>

      <section class="panel report-section">
        <div class="panel-head"><h2>Users and queue participation</h2>
          <div class="btn-row no-print"><span class="small muted">${shownUsers.length < r.users.length ? `All registered students and the ${WALK_IN_ROWS} most frequent walk-ins (${shownUsers.length} of ${r.users.length}); the CSV has all` : `${r.users.length} people`}</span>${csvButton('users')}</div></div>
        <div class="table-wrap"><table>
          <thead><tr><th scope="col">Student</th><th scope="col">Visits</th><th scope="col">Served</th><th scope="col">No-shows</th><th scope="col">Left / canceled</th><th scope="col">Avg wait</th><th scope="col">Last visit</th><th scope="col">Services used</th></tr></thead>
          <tbody>${shownUsers.map(x => `<tr>
            <td><strong>${esc(x.name)}</strong><span class="sub">${x.email ? esc(x.email) : 'Walk-in (no account)'}${x.waitingNow ? ` · waiting now in ${esc(x.waitingNow)}` : ''}</span></td>
            <td class="num">${x.visits}</td><td class="num">${x.served}</td><td class="num">${x.noShows}</td><td class="num">${x.leftOrCanceled}</td>
            <td class="num">${x.served ? `${x.avgWait} min` : '—'}</td>
            <td class="num">${x.lastVisit ? date(x.lastVisit) : '—'}</td>
            <td><span class="small">${esc(x.services) || '<span class="muted">None in this period</span>'}</span></td></tr>`).join('')}</tbody>
        </table></div>
      </section>

      <section class="panel report-section">
        <div class="panel-head"><h2>Visit history</h2>
          <div class="btn-row no-print"><span class="small muted">${r.visits.length > VISIT_ROWS ? `Newest ${VISIT_ROWS} of ${r.visits.length} shown; the CSV has all` : `${r.visits.length} visits`}</span>${csvButton('visits')}</div></div>
        ${r.visits.length ? `<div class="table-wrap"><table>
          <thead><tr><th scope="col">Ended</th><th scope="col">Student</th><th scope="col">Service</th><th scope="col">Wait</th><th scope="col">Outcome</th></tr></thead>
          <tbody>${r.visits.slice(0, VISIT_ROWS).map(v => `<tr>
            <td class="num">${date(v.endedAt)} ${time(v.endedAt)}</td>
            <td>${esc(v.student)}<span class="sub">${v.email ? esc(v.email) : 'Walk-in'}</span></td>
            <td>${esc(v.service)}</td><td class="num">${v.wait} min</td><td>${outcome(v.outcome)}</td></tr>`).join('')}</tbody>
        </table></div>` : '<p class="muted">No visits in this period.</p>'}
      </section>`;
  }

  render();
  // Live data: refresh when a student joins, an advisor serves, etc.
  document.addEventListener('qs:change', render);
})();
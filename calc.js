/*
 * 給料計算ロジック（画面から独立。ブラウザでは window.Calc、Node では require で読み込める）
 *
 * 時刻は "HH:MM"、日付は "YYYY-MM-DD" の文字列。金額は円。
 * 端数は締め月の合計で 1 円未満を四捨五入する。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Calc = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DAY = 1440;

  function defaultSettings() {
    return {
      // 名前付きの時給。シフトごとに選ぶ
      wages: [{ id: 'w1', name: '通常', hourly: 1200 }],
      night: { enabled: true, start: '22:00', end: '05:00', rate: 0.25 },
      overtime: { enabled: true, thresholdHours: 8, rate: 0.25 },
      // 深夜かつ残業の時間の割増率（0.5 = 時給の1.5倍）
      nightOvertime: { rate: 0.5 },
      // mode: 'daily'（出勤日ごとに選んだ交通費） | 'monthly'（定額） | 'none'
      // options: 名前付きの交通費。シフトごとに選ぶ
      transport: { mode: 'daily', monthly: 0, options: [{ id: 't1', name: '通常', amount: 0 }] },
      // 支給のしかた：'semimonthly'（月2回：1〜15日分・16日〜月末分） | 'monthly'（月1回）
      paySchedule: 'semimonthly',
      // 月2回のとき：1〜15日分は当月25日、16日〜月末分は翌月10日
      semi: { firstOffset: 0, firstDay: 25, secondOffset: 1, secondDay: 10 },
      // 月1回のとき
      closingDay: 0, // 0 = 末日締め
      payMonthOffset: 1, // 0 = 当月払い, 1 = 翌月払い
      payDay: 25,
      walls: [
        { label: '扶養の目安（学生）', amount: 1500000, includeTransport: true },
        { label: '所得税がかかる目安', amount: 1780000, includeTransport: false },
      ],
    };
  }

  // ---------- 小物 ----------
  function toMin(hhmm) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  }
  function parseDate(s) {
    const [y, mo, d] = s.split('-').map(Number);
    return new Date(Date.UTC(y, mo - 1, d));
  }
  function fmtDate(dt) {
    return dt.getUTCFullYear() + '-' + String(dt.getUTCMonth() + 1).padStart(2, '0') + '-' + String(dt.getUTCDate()).padStart(2, '0');
  }
  function addDays(s, n) {
    const d = parseDate(s);
    d.setUTCDate(d.getUTCDate() + n);
    return fmtDate(d);
  }
  function dayOfWeek(s) {
    return parseDate(s).getUTCDay(); // 0=日 … 6=土
  }
  function daysInMonth(y, m) {
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
  }
  function shiftMonth(y, m, n) {
    const t = y * 12 + (m - 1) + n;
    return [Math.floor(t / 12), (t % 12) + 1];
  }

  /** シフトの時給：保存時の時給 → 選んだ時給 → 最初の時給 */
  function wageOf(settings, shift) {
    if (shift.hourly != null && shift.hourly !== '' && !isNaN(Number(shift.hourly))) return Number(shift.hourly);
    const list = settings.wages || [];
    const w = list.find((x) => x.id === shift.wageId) || list[0];
    return w ? Number(w.hourly) || 0 : 0;
  }

  /** シフトの交通費：保存時の金額 → 選んだ交通費 → 最初の交通費 */
  function transportOf(settings, shift) {
    if (shift.transport != null && shift.transport !== '' && !isNaN(Number(shift.transport))) return Number(shift.transport);
    const list = (settings.transport && settings.transport.options) || [];
    const t = list.find((x) => x.id === shift.transportId) || list[0];
    return t ? Number(t.amount) || 0 : 0;
  }

  function isNightMinute(settings, minuteOfDay) {
    const n = settings.night;
    if (!n || !n.enabled) return false;
    const s = toMin(n.start);
    const e = toMin(n.end);
    if (s === null || e === null || s === e) return false;
    return s < e ? minuteOfDay >= s && minuteOfDay < e : minuteOfDay >= s || minuteOfDay < e;
  }

  /**
   * 1 シフト分の内訳。priorWorkedMin = 同じ日の前のシフトで働いた分（残業を日単位で判定するため）
   * 休憩はシフトの中ほどに置いて計算する（深夜にかかるかどうかに影響するため）
   */
  function calcShift(settings, shift, priorWorkedMin, cutoff) {
    // cutoff：シフトの日付の 0:00 から数えた分。指定するとその時刻までの分だけ計算する（「今までに稼いだ額」用）
    priorWorkedMin = priorWorkedMin || 0;
    let start = toMin(shift.start);
    let end = toMin(shift.end);
    const empty = { workedMin: 0, nightMin: 0, otMin: 0, nightOtMin: 0, breakMin: 0, wage: 0, pay: { base: 0, night: 0, overtime: 0, nightOvertime: 0, total: 0 } };
    if (start === null || end === null) return Object.assign(empty, { error: '時刻が正しくありません' });
    if (end <= start) end += DAY; // 日付をまたぐシフト
    const span = end - start;

    const breakMin = Math.min(Math.max(0, Number(shift.breakMin) || 0), span);
    const bs = start + Math.floor((span - breakMin) / 2);
    const be = bs + breakMin;

    const thr = settings.overtime && settings.overtime.enabled ? Number(settings.overtime.thresholdHours) * 60 : Infinity;
    // 深夜だけ / 残業だけ / 深夜かつ残業 に分けて数える
    let worked = 0, nightOnly = 0, otOnly = 0, both = 0;
    const stop = cutoff == null ? end : Math.min(end, cutoff);
    for (let m = start; m < stop; m++) {
      if (m >= bs && m < be) continue;
      worked++;
      const isOt = priorWorkedMin + worked > thr;
      const isNight = isNightMinute(settings, m % DAY);
      if (isOt && isNight) both++;
      else if (isOt) otOnly++;
      else if (isNight) nightOnly++;
    }

    const wage = wageOf(settings, shift);
    const nOn = !!(settings.night && settings.night.enabled);
    const oOn = !!(settings.overtime && settings.overtime.enabled);
    const nr = nOn ? Number(settings.night.rate) || 0 : 0;
    const or = oOn ? Number(settings.overtime.rate) || 0 : 0;
    // 深夜かつ残業は専用の割増率（初期値 50% ＝ 時給の1.5倍）
    const br = settings.nightOvertime && settings.nightOvertime.rate != null ? Number(settings.nightOvertime.rate) || 0 : nr + or;
    const pay = {
      base: (wage * worked) / 60,
      night: (wage * nr * nightOnly) / 60,
      overtime: (wage * or * otOnly) / 60,
      nightOvertime: (wage * br * both) / 60,
    };
    pay.total = pay.base + pay.night + pay.overtime + pay.nightOvertime;
    return {
      workedMin: worked,
      nightMin: nightOnly + both, // 深夜に働いた時間（残業と重なる分を含む）
      otMin: otOnly + both, // 残業した時間（深夜と重なる分を含む）
      nightOtMin: both,
      breakMin, wage, pay, error: null,
    };
  }

  /** 複数シフト（同じ日は残業判定を合算、交通費は 1 日 1 回） */
  function calcShifts(settings, shifts) {
    const sorted = shifts.slice().sort((a, b) => (a.date === b.date ? (toMin(a.start) || 0) - (toMin(b.start) || 0) : a.date < b.date ? -1 : 1));
    const workedByDate = {};
    const daily = settings.transport && settings.transport.mode === 'daily';
    return sorted.map((s) => {
      const prior = workedByDate[s.date] || 0;
      const result = calcShift(settings, s, prior);
      const first = !(s.date in workedByDate); // 交通費は 1 日 1 回（その日の最初のシフトの交通費）
      workedByDate[s.date] = prior + result.workedMin;
      return { shift: s, result, prior, transport: daily && first ? transportOf(settings, s) : 0 };
    });
  }

  /** 締め日に合わせた期間。closingYM = 'YYYY-MM' */
  function isSemi(settings) {
    return settings.paySchedule === 'semimonthly';
  }

  function periodFor(settings, closingYM) {
    const [y, m] = closingYM.split('-').map(Number);
    const cd = isSemi(settings) ? 0 : Number(settings.closingDay) || 0; // 月2回のときは 1日〜月末 で 1 か月
    if (cd <= 0 || cd >= 31) {
      return { from: fmtDate(new Date(Date.UTC(y, m - 1, 1))), to: fmtDate(new Date(Date.UTC(y, m - 1, daysInMonth(y, m)))) };
    }
    const [py, pm] = shiftMonth(y, m, -1);
    const from = addDays(fmtDate(new Date(Date.UTC(py, pm - 1, Math.min(cd, daysInMonth(py, pm))))), 1);
    const to = fmtDate(new Date(Date.UTC(y, m - 1, Math.min(cd, daysInMonth(y, m)))));
    return { from, to };
  }

  /** ある日付がどの締め月に入るか */
  function closingMonthOf(settings, date) {
    const d = parseDate(date);
    let y = d.getUTCFullYear();
    let m = d.getUTCMonth() + 1;
    const cd = isSemi(settings) ? 0 : Number(settings.closingDay) || 0;
    if (cd > 0 && d.getUTCDate() > Math.min(cd, daysInMonth(y, m))) [y, m] = shiftMonth(y, m, 1);
    return y + '-' + String(m).padStart(2, '0');
  }

  /** y 年 m 月から offset か月後の day 日（月末を超えるときは月末） */
  function payDateAt(y, m, offset, day) {
    const [py, pm] = shiftMonth(y, m, Number(offset) || 0);
    const d = Math.min(Number(day) || daysInMonth(py, pm), daysInMonth(py, pm));
    return fmtDate(new Date(Date.UTC(py, pm - 1, d)));
  }

  /** 締め月の（最初の）支給日 */
  function payDateFor(settings, closingYM) {
    const [y, m] = closingYM.split('-').map(Number);
    if (isSemi(settings)) return payDateAt(y, m, settings.semi.firstOffset, settings.semi.firstDay);
    return payDateAt(y, m, settings.payMonthOffset, settings.payDay);
  }

  /** シフトの計算結果をまとめる（端数は 1 円未満四捨五入） */
  function sumRows(rows) {
    const sum = { days: 0, workedMin: 0, nightMin: 0, otMin: 0, nightOtMin: 0, base: 0, night: 0, overtime: 0, nightOvertime: 0, transport: 0 };
    const dates = new Set();
    rows.forEach(({ shift, result, transport }) => {
      if (result.error) return;
      dates.add(shift.date);
      ['workedMin', 'nightMin', 'otMin', 'nightOtMin'].forEach((k) => (sum[k] += result[k]));
      ['base', 'night', 'overtime', 'nightOvertime'].forEach((k) => (sum[k] += result.pay[k]));
      sum.transport += transport;
    });
    sum.days = dates.size;
    ['base', 'night', 'overtime', 'nightOvertime', 'transport'].forEach((k) => (sum[k] = Math.round(sum[k])));
    return finish(sum);
  }
  function finish(sum) {
    sum.salary = sum.base + sum.night + sum.overtime + sum.nightOvertime; // 交通費を除いた給与
    sum.total = sum.salary + sum.transport;
    return sum;
  }

  /**
   * 締め月 1 か月分の集計。payments は支給ごとの内訳
   * （月2回なら「1〜15日分」「16日〜月末分」の 2 件、月1回なら 1 件）
   */
  function summarizePeriod(settings, shifts, closingYM) {
    const p = periodFor(settings, closingYM);
    const rows = calcShifts(settings, shifts.filter((s) => s.date >= p.from && s.date <= p.to));
    const [y, m] = closingYM.split('-').map(Number);
    let parts;
    if (isSemi(settings)) {
      const mid = closingYM + '-15';
      const last = daysInMonth(y, m);
      parts = [
        { label: '1〜15日分', from: p.from, to: mid, payDate: payDateAt(y, m, settings.semi.firstOffset, settings.semi.firstDay) },
        { label: `16〜${last}日分`, from: closingYM + '-16', to: p.to, payDate: payDateAt(y, m, settings.semi.secondOffset, settings.semi.secondDay) },
      ];
    } else {
      parts = [{ label: '', from: p.from, to: p.to, payDate: payDateFor(settings, closingYM) }];
    }
    const payments = parts.map((pt) => Object.assign(pt, { sum: sumRows(rows.filter((r) => r.shift.date >= pt.from && r.shift.date <= pt.to)) }));
    // 毎月定額の交通費は、その月で最初に出勤がある支給に入れる
    if (settings.transport && settings.transport.mode === 'monthly') {
      const first = payments.find((pm) => pm.sum.days > 0);
      if (first) { first.sum.transport += Math.round(Number(settings.transport.monthly) || 0); finish(first.sum); }
    }
    const sum = { days: sumRows(rows).days };
    ['workedMin', 'nightMin', 'otMin', 'nightOtMin', 'base', 'night', 'overtime', 'nightOvertime', 'transport'].forEach((k) => {
      sum[k] = payments.reduce((a, pm) => a + pm.sum[k], 0);
    });
    finish(sum);
    return { closingYM, period: p, payDate: payments[0].payDate, payments, rows, sum };
  }

  function daysBetween(a, b) {
    return Math.round((parseDate(b) - parseDate(a)) / 86400000);
  }

  /**
   * 今の時刻までに稼いだ額（締め月の中、入力済みのシフトの時間だけ。分単位）
   * nowDate = 'YYYY-MM-DD'、nowMin = その日の 0:00 からの分
   * 交通費は含めない（給与だけ）。端数処理は月の集計と同じ
   */
  function earnedUntil(settings, shifts, closingYM, nowDate, nowMin) {
    const p = periodFor(settings, closingYM);
    const rows = calcShifts(settings, shifts.filter((s) => s.date >= p.from && s.date <= p.to));
    const sum = { base: 0, night: 0, overtime: 0, nightOvertime: 0 };
    let workedMin = 0, current = null, next = null;
    rows.forEach(({ shift, result, prior }) => {
      if (result.error) return;
      const start = toMin(shift.start);
      let end = toMin(shift.end);
      if (end <= start) end += DAY;
      const cutoff = daysBetween(shift.date, nowDate) * DAY + nowMin;
      if (cutoff <= start) {
        if (!next) next = { shift, pay: result.pay.total };
        return;
      }
      const r = calcShift(settings, shift, prior, cutoff);
      Object.keys(sum).forEach((k) => (sum[k] += r.pay[k]));
      workedMin += r.workedMin;
      if (cutoff < end) {
        current = { shift, earned: r.pay.total, full: result.pay.total, workedMin: r.workedMin, remainingMin: end - cutoff };
      }
    });
    const earned = Object.keys(sum).reduce((a, k) => a + Math.round(sum[k]), 0);
    return { earned, workedMin, current, next };
  }

  /** 支給日ベースで 1 年分（1〜12 月支給分） */
  function summarizeYear(settings, shifts, year) {
    // 支給日がその年に入る支給をすべて集める（前の年の締め月の分も含む）
    const payments = [];
    for (let i = -3; i <= 12; i++) {
      const [cy, cm] = shiftMonth(year, 1, i - 1);
      summarizePeriod(settings, shifts, cy + '-' + String(cm).padStart(2, '0')).payments.forEach((pm) => {
        if (pm.payDate.slice(0, 4) === String(year)) payments.push(pm);
      });
    }
    const salary = payments.reduce((a, pm) => a + pm.sum.salary, 0);
    const transport = payments.reduce((a, pm) => a + pm.sum.transport, 0);
    return { year, payments, salary, transport, total: salary + transport };
  }

  /**
   * 保存データを今の形にそろえる（前のバージョンのデータも読めるように）
   * 旧形式：wages = [{ from, hourly }]（改定履歴）、シフトに hourly なし
   */
  function migrate(data) {
    const d = defaultSettings();
    const src = (data && data.settings) || {};
    const settings = Object.assign({}, d, src);
    ['night', 'overtime', 'nightOvertime', 'transport', 'semi'].forEach((k) => (settings[k] = Object.assign({}, d[k], src[k] || {})));
    if (!Array.isArray(settings.walls)) settings.walls = d.walls;
    let shifts = data && Array.isArray(data.shifts) ? data.shifts.slice() : [];

    const old = Array.isArray(src.wages) && src.wages.some((w) => w && w.from && !w.id);
    if (old) {
      const hist = src.wages.filter((w) => w.from).sort((a, b) => (a.from < b.from ? -1 : 1));
      const at = (date) => {
        const ok = hist.filter((w) => w.from <= date);
        return Number((ok.length ? ok[ok.length - 1] : hist[0]).hourly) || 0;
      };
      settings.wages = [{ id: 'w1', name: '通常', hourly: Number(hist[hist.length - 1].hourly) || 0 }];
      shifts = shifts.map((s) => Object.assign({}, s, { wageId: 'w1', hourly: s.hourly != null ? s.hourly : at(s.date) }));
    } else if (!Array.isArray(settings.wages) || !settings.wages.length) {
      settings.wages = d.wages;
    }
    // 交通費：旧形式（1日あたりの金額 daily）→ 名前付きの交通費 1 件
    const tr = settings.transport;
    const srcT = src.transport || {};
    if (!Array.isArray(srcT.options) || !srcT.options.length) {
      tr.options = [{ id: 't1', name: '通常', amount: Number(srcT.daily) || 0 }];
      if (srcT.daily != null) {
        shifts = shifts.map((s) => Object.assign({}, s, {
          transportId: 't1',
          // 以前シフトごとに入れた交通費はそのまま、無ければ当時の1日あたりの金額
          transport: s.transport != null && s.transport !== '' ? Number(s.transport) : Number(srcT.daily) || 0,
        }));
      }
    }
    delete tr.daily;
    // 使わなくなった項目を落とす
    delete settings.holiday;
    delete settings.rounding;
    shifts = shifts.map((s) => ({
      id: s.id, date: s.date, start: s.start, end: s.end, breakMin: Number(s.breakMin) || 0,
      wageId: s.wageId, hourly: s.hourly, transportId: s.transportId, transport: s.transport == null || s.transport === '' ? undefined : Number(s.transport),
    }));
    return { settings, shifts };
  }

  return {
    defaultSettings, toMin, addDays, dayOfWeek, wageOf, transportOf, calcShift, calcShifts,
    periodFor, closingMonthOf, payDateFor, summarizePeriod, summarizeYear, earnedUntil, migrate,
  };
});

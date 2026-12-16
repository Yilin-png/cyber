/* 通用小工具 */
window.CC = window.CC || {};

CC.$ = s => document.querySelector(s);
CC.$$ = s => [...document.querySelectorAll(s)];
CC.esc = s => String(s).replace(/[&<>"]/g, c =>
  ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

/** 统一按北京时间展示（服务端存的是 UTC ISO） */
CC.fmtChinaTime = (iso, withSeconds = false) => {
  if (!iso) return "—";
  try {
    const opts = {
      timeZone: "Asia/Shanghai",
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    };
    if (withSeconds) opts.second = "2-digit";
    return new Date(iso).toLocaleString("zh-CN", opts);
  } catch (_) {
    return String(iso);
  }
};

/** 解析报名表拼出的 intentDates（兼容单场活动报名与旧自由文本） */
CC.parseIntent = (raw) => {
  const text = String(raw || "").trim();
  const out = {
    nextLabel: "",
    joinNext: "",
    period: "",
    slot: "",
    area: "",
    note: "",
    legacy: text
  };
  if (!text) return out;

  if (/^活动报名：/.test(text)) {
    const parts = text.replace(/^活动报名：\s*/, "").split(/[｜|]/).map((s) => s.trim()).filter(Boolean);
    let head = parts[0] || "";
    const placeM = head.match(/（([^）]+)）\s*$/);
    if (placeM) {
      out.area = placeM[1].trim();
      head = head.slice(0, placeM.index).trim();
    }
    const whenM = head.match(/^(\d{4}[./-]\d{1,2}[./-]\d{1,2}(?:\s+[^\s]+)?)\s+(.+)$/);
    if (whenM) {
      out.period = whenM[1].trim();
      out.nextLabel = whenM[2].trim();
    } else {
      out.nextLabel = head;
    }
    const extraNotes = [];
    for (const part of parts.slice(1)) {
      if (/^补充：/.test(part)) {
        const v = part.replace(/^补充：\s*/, "").trim();
        if (v) extraNotes.push(v);
      } else if (!out.joinNext) {
        out.joinNext = part;
      } else {
        extraNotes.push(part);
      }
    }
    out.note = extraNotes.join(" · ");
    out.legacy = "";
    return out;
  }

  const joinM = text.match(/(?:最近一期|后续活动)（([^）]+)）：\s*([^｜]+)/);
  if (joinM) {
    out.nextLabel = joinM[1].trim();
    out.joinNext = joinM[2].trim();
    out.legacy = "";
  }

  const grab = (key) => {
    const m = text.match(new RegExp(`${key}：\\s*([^｜]+)`));
    return m ? m[1].trim() : "";
  };
  out.period = grab("日期") || grab("区间");
  out.slot = grab("时段");
  out.area = grab("地点") || grab("片区");
  out.note = grab("补充");

  if (!out.joinNext && !out.period && !out.slot && !out.area) {
    out.legacy = text;
  }
  return out;
};

/** 今天（北京时间）YYYY-MM-DD，给 date input 用 */
CC.todayChina = () =>
  new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });

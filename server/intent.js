/** 解析报名表拼出的 intentDates 文案（兼容旧自由文本） */
function parseIntent(raw) {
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

  /* 旧版「日期 · 时段 · 形式」或纯文本 */
  if (!out.joinNext && !out.period && !out.slot && !out.area) {
    out.legacy = text;
  }
  return out;
}

/** 提取报名记录对应的活动场次标识，避免同一人跨场次报名被误拦 */
function intentSessionKey(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  const joinM = text.match(/(?:最近一期|后续活动)（([^）]+)）/);
  if (joinM) return `next:${joinM[1].trim().toLowerCase()}`;
  const first = text.split(/[｜|]/)[0].trim();
  return first.toLowerCase();
}

module.exports = { parseIntent, intentSessionKey };

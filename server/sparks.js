const crypto = require("crypto");

const SPARK_STATUSES = ["pending", "shortlisted", "confirmed", "past", "rejected"];
const SPARK_MODES = ["self", "nominate"];
const SPARK_FORMATS = ["live-demo", "case-walkthrough", "problem-clinic", "flexible"];
const SPARK_DURATIONS = ["15分钟", "20分钟", "30分钟", "时间灵活"];

function safeText(s, max = 500) {
  return String(s == null ? "" : s).trim().slice(0, max);
}

function defaultSparkConfig() {
  return {
    issue: "第四期",
    title: "第四期 · 引玉人征集中",
    subtitle: "每期邀请 1–2 位领衔分享人，带一个真实 AI 实践案例或待解难题开场，抛砖引玉，开启全场深度交流。",
    targetCount: 2,
    open: true,
    deadline: ""
  };
}

function normalizeSparkConfig(raw) {
  const base = defaultSparkConfig();
  const src = raw && typeof raw === "object" ? raw : {};
  const issue = safeText(src.issue, 30) || base.issue;
  const title = safeText(src.title, 80) || `${issue} · 引玉人征集中`;
  const subtitle = safeText(src.subtitle, 240) || base.subtitle;
  const parsedTarget = Number.parseInt(src.targetCount, 10);
  const targetCount = Number.isFinite(parsedTarget)
    ? Math.max(1, Math.min(10, parsedTarget))
    : base.targetCount;
  const open = typeof src.open === "boolean" ? src.open : base.open;
  const deadline = safeText(src.deadline, 60);
  return { issue, title, subtitle, targetCount, open, deadline };
}

function sparkStatusLabel(status) {
  return {
    pending: "待审核",
    shortlisted: "上墙候选",
    confirmed: "已确认",
    past: "往期",
    rejected: "暂不采纳"
  }[status] || "待审核";
}

function sparkFormatLabel(format) {
  return {
    "live-demo": "现场演示",
    "case-walkthrough": "案例拆解",
    "problem-clinic": "难题共诊",
    flexible: "形式灵活"
  }[format] || "形式灵活";
}

function sparkModeLabel(mode) {
  return mode === "nominate" ? "推荐他人" : "自荐";
}

function voteCountOf(row) {
  if (Array.isArray(row && row.voterKeys)) return row.voterKeys.length;
  const n = Number(row && row.votes);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function hashVoterKey(voterId, ip) {
  const cleanToken = safeText(voterId, 80);
  const basis = cleanToken.length >= 8 ? `tok:${cleanToken}` : `ip:${safeText(ip, 80) || "unknown"}`;
  return crypto.createHash("sha256").update(basis).digest("hex").slice(0, 24);
}

/** 公开输出：严格剥离联系方式、组织者配合备注、管理员备注及审计元信息 */
function publicSpark(row, voterHash) {
  const voterKeys = Array.isArray(row.voterKeys) ? row.voterKeys : [];
  return {
    id: row.id,
    mode: row.mode === "nominate" ? "nominate" : "self",
    recommended: row.mode === "nominate",
    issue: row.issue || "",
    speakerName: row.speakerName || "",
    topic: row.topic || "",
    summary: row.summary || "",
    format: SPARK_FORMATS.includes(row.format) ? row.format : "flexible",
    duration: row.duration || "20分钟",
    status: SPARK_STATUSES.includes(row.status) ? row.status : "pending",
    votes: voteCountOf(row),
    voted: !!(voterHash && voterKeys.includes(voterHash)),
    createdAt: row.createdAt || null,
    reviewedAt: row.reviewedAt || null
  };
}

function adminSpark(row) {
  return {
    id: row.id,
    mode: row.mode === "nominate" ? "nominate" : "self",
    issue: row.issue || "",
    speakerName: row.speakerName || "",
    recommenderName: row.recommenderName || "",
    contact: row.contact || "",
    topic: row.topic || "",
    summary: row.summary || "",
    format: SPARK_FORMATS.includes(row.format) ? row.format : "flexible",
    duration: row.duration || "20分钟",
    supportNeeded: row.supportNeeded || "",
    status: SPARK_STATUSES.includes(row.status) ? row.status : "pending",
    votes: voteCountOf(row),
    createdAt: row.createdAt || null,
    updatedAt: row.updatedAt || null,
    reviewedAt: row.reviewedAt || null,
    adminNote: row.adminNote || ""
  };
}

function buildPublicSparksPayload(db, voterHash) {
  const config = normalizeSparkConfig(db && db.sparkConfig);
  const list = Array.isArray(db && db.sparks) ? db.sparks : [];

  const confirmed = list
    .filter((s) => s.status === "confirmed")
    .sort((a, b) => String(b.reviewedAt || b.createdAt || "").localeCompare(String(a.reviewedAt || a.createdAt || "")))
    .map((s) => publicSpark(s, voterHash));

  const shortlisted = list
    .filter((s) => s.status === "shortlisted")
    .sort((a, b) => (voteCountOf(b) - voteCountOf(a)) || String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
    .map((s) => publicSpark(s, voterHash));

  const past = list
    .filter((s) => s.status === "past")
    .sort((a, b) =>
      String(b.reviewedAt || b.createdAt || "").localeCompare(String(a.reviewedAt || a.createdAt || ""))
    )
    .map((s) => publicSpark(s, voterHash));

  const currentConfirmedCount = confirmed.filter((s) => !config.issue || s.issue === config.issue).length;

  return {
    config,
    stats: {
      confirmedCount: confirmed.length,
      currentConfirmedCount,
      shortlistedCount: shortlisted.length,
      pastCount: past.length,
      targetCount: config.targetCount
    },
    confirmed,
    shortlisted,
    past
  };
}

function validatePublicSparkInput(body, config) {
  const cfg = normalizeSparkConfig(config);
  if (!cfg.open) {
    return { error: "当前期次引玉人征集暂未开放，欢迎关注下一期通知。", status: 400 };
  }
  if (safeText(body && body.website, 100)) {
    return { error: "提交未通过校验", status: 400 };
  }

  const rawMode = safeText(body && body.mode, 20);
  const mode = SPARK_MODES.includes(rawMode) ? rawMode : "self";
  const issue = safeText(body && body.issue, 30) || cfg.issue;
  const speakerName = safeText(body && body.speakerName, 40);
  const recommenderName = mode === "nominate" ? safeText(body && body.recommenderName, 40) : "";
  const contact = safeText(body && body.contact, 80);
  const topic = safeText(body && body.topic, 120);
  const summary = safeText(body && body.summary, 1000);
  const rawFormat = safeText(body && body.format, 30);
  const format = SPARK_FORMATS.includes(rawFormat) ? rawFormat : "flexible";
  const rawDuration = safeText(body && body.duration, 20);
  const duration = SPARK_DURATIONS.includes(rawDuration) ? rawDuration : "20分钟";
  const supportNeeded = safeText(body && body.supportNeeded, 300);

  if (!speakerName || speakerName.length < 2) {
    return {
      error: mode === "nominate" ? "请填写被推荐人的称呼（至少 2 个字）" : "请填写你的称呼（至少 2 个字）",
      status: 400
    };
  }
  if (mode === "nominate" && (!recommenderName || recommenderName.length < 2)) {
    return { error: "请填写你的称呼（至少 2 个字）", status: 400 };
  }
  if (!contact || contact.length < 2) {
    return { error: "请留下联系方式（仅组织者可见，便于沟通确认）", status: 400 };
  }
  if (!topic || topic.length < 4) {
    return { error: "请填写拟抛出的主题（至少 4 个字）", status: 400 };
  }
  if (!summary || summary.length < 10) {
    return { error: "请简单补充应用场景、做法或难题（至少 10 个字）", status: 400 };
  }

  return {
    data: {
      mode,
      issue,
      speakerName,
      recommenderName,
      contact,
      topic,
      summary,
      format,
      duration,
      supportNeeded
    }
  };
}

function validateAdminSparkInput(body, config) {
  const cfg = normalizeSparkConfig(config);
  const rawMode = safeText(body && body.mode, 20);
  const mode = SPARK_MODES.includes(rawMode) ? rawMode : "self";
  const issue = safeText(body && body.issue, 30) || cfg.issue;
  const speakerName = safeText(body && body.speakerName, 40);
  const recommenderName = mode === "nominate" ? safeText(body && body.recommenderName, 40) : "";
  const contact = safeText(body && body.contact, 80);
  const topic = safeText(body && body.topic, 120);
  const summary = safeText(body && body.summary, 1000);
  const rawFormat = safeText(body && body.format, 30);
  const format = SPARK_FORMATS.includes(rawFormat) ? rawFormat : "flexible";
  const rawDuration = safeText(body && body.duration, 20);
  const duration = SPARK_DURATIONS.includes(rawDuration) ? rawDuration : "20分钟";
  const supportNeeded = safeText(body && body.supportNeeded, 300);
  const rawStatus = safeText(body && body.status, 20);
  const status = SPARK_STATUSES.includes(rawStatus) ? rawStatus : "confirmed";
  const adminNote = safeText(body && body.adminNote, 300);

  if (!speakerName) return { error: "请填写引玉人称呼", status: 400 };
  if (!topic) return { error: "请填写主题", status: 400 };

  return {
    data: {
      mode,
      issue,
      speakerName,
      recommenderName,
      contact,
      topic,
      summary,
      format,
      duration,
      supportNeeded,
      status,
      adminNote
    }
  };
}

function buildSparksCsv(sparks, formatChinaTime) {
  const cell = (v) => {
    let s = String(v == null ? "" : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const header = [
    "提交时间", "提交方式", "意向期次", "引玉人", "推荐人", "联系方式",
    "拟抛主题", "内容说明", "分享形式", "预计时长", "所需配合",
    "状态", "附议票数", "审核时间", "管理员备注"
  ];
  const lines = [header.map(cell).join(",")];
  for (const s of sparks || []) {
    lines.push([
      formatChinaTime(s.createdAt),
      sparkModeLabel(s.mode),
      s.issue || "",
      s.speakerName || "",
      s.recommenderName || "",
      s.contact || "",
      s.topic || "",
      s.summary || "",
      sparkFormatLabel(s.format),
      s.duration || "",
      s.supportNeeded || "",
      sparkStatusLabel(s.status),
      voteCountOf(s),
      formatChinaTime(s.reviewedAt),
      s.adminNote || ""
    ].map(cell).join(","));
  }
  return "\uFEFF" + lines.join("\r\n");
}

module.exports = {
  SPARK_STATUSES,
  SPARK_MODES,
  SPARK_FORMATS,
  SPARK_DURATIONS,
  defaultSparkConfig,
  normalizeSparkConfig,
  sparkStatusLabel,
  sparkFormatLabel,
  sparkModeLabel,
  voteCountOf,
  hashVoterKey,
  publicSpark,
  adminSpark,
  buildPublicSparksPayload,
  validatePublicSparkInput,
  validateAdminSparkInput,
  buildSparksCsv
};

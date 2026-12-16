import memberSpells from "../server/content/member-spells.json";
import memberSpellsEN from "../server/content/member-spells.en.json";
/**
 * Cloudflare Worker：赛博法师 API
 * 静态页由 Workers Assets 托管（app/）；本 Worker 处理 /api/*
 */
import { Hono } from "hono";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { CyberStore, getStore } from "./store.js";
import {
  uid,
  hashPass,
  verifyPass,
  genPasscode,
  genHandle,
  handleOf
} from "./crypto-util.js";
import { limiter, hit, reset } from "./ratelimit.js";
import {
  readSession,
  sessionCookie,
  clearSessionCookie,
  cookieSecure
} from "./session.js";
import { GATHERINGS, gatheringBodyHtml, localizedGathering } from "./gatherings.js";
import { formatChinaTime } from "./time.js";
import { parseIntent, intentSessionKey } from "./intent.js";
import {
  SPARK_STATUSES,
  SPARK_FORMATS,
  SPARK_DURATIONS,
  SPARK_MODES,
  normalizeSparkConfig,
  hashVoterKey,
  voteCountOf,
  adminSpark,
  buildPublicSparksPayload,
  validatePublicSparkInput,
  validateAdminSparkInput,
  buildSparksCsv
} from "./sparks.js";

export { CyberStore };

const DEMO_HANDLE = "demo_caster";
const DEMO_PASS = "CAST-DEMO";

function safeText(s, max = 500) {
  return String(s || "").trim().slice(0, max);
}

function publicGathering(g) {
  return {
    id: g.id,
    date: g.date,
    time: g.time || "",
    title: g.title,
    mode: g.mode,
    place: g.place,
    status: g.status || "past",
    summary: g.summary,
    topics: g.topics || [],
    link: g.link || ""
  };
}

function adminApplication(row, user) {
  const issued = row.issuedGatherings || [];
  const live = user && Array.isArray(user.gatherings) ? user.gatherings : issued;
  return {
    id: row.id,
    name: row.name,
    handle: handleOf(row),
    contact: row.contact || "",
    intentDates: row.intentDates || "",
    message: row.message || "",
    status: row.status,
    createdAt: row.createdAt,
    approvedAt: row.approvedAt || null,
    rejectedAt: row.rejectedAt || null,
    rejectReason: row.rejectReason || "",
    issuedGatherings: issued,
    userId: user ? user.id : null,
    gatherings: live
  };
}

function findUserByApp(db, appRow) {
  const handle = handleOf(appRow).toLowerCase();
  return db.users.find((u) => handleOf(u).toLowerCase() === handle) || null;
}

function canAccessGathering(user, gatheringId, session) {
  if (session && session.adminUser) return true;
  if (!user || !Array.isArray(user.gatherings) || !user.gatherings.length) return false;
  if (user.gatherings.includes(gatheringId)) return true;
  const g = GATHERINGS.find((x) => x.id === gatheringId);
  /* 已发布的往期纪要对现有成员开放，避免账号仍绑着旧期次时正文被锁住。 */
  return !!(g && g.status === "past");
}

function secrets(env) {
  return {
    sessionSecret: env.SESSION_SECRET || "",
    wechatAppId: env.WECHAT_APP_ID || "",
    wechatAppSecret: env.WECHAT_APP_SECRET || "",
    publicBase: (env.PUBLIC_BASE || "").replace(/\/$/, ""),
    disableDemo: true,
    admins: [
      {
        username: String(env.ADMIN1_USER || "").trim().toLowerCase(),
        password: String(env.ADMIN1_PASS || "")
      },
      {
        username: String(env.ADMIN2_USER || "").trim().toLowerCase(),
        password: String(env.ADMIN2_PASS || "")
      },
      {
        username: String(env.ADMIN3_USER || "").trim().toLowerCase(),
        password: String(env.ADMIN3_PASS || "")
      }
    ].filter((a) => a.username && a.password)
  };
}

function safeEqualStr(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

function findAdmin(env, username, password) {
  const u = String(username || "").trim().toLowerCase();
  const p = String(password || "");
  if (!u || !p) return null;
  return secrets(env).admins.find((a) => a.username === u && safeEqualStr(a.password, p)) || null;
}

/** DO RPC 不能传函数：在 Worker 侧 load → 修改 → save */
async function mutate(store, fn) {
  const db = await store.load();
  const out = await fn(db);
  await store.save(db);
  return out;
}

async function ensureDemoUser(store, env) {
  const { disableDemo } = secrets(env);
  if (disableDemo) return;

  const existing = await store.load();
  const user = existing.users.find((u) => handleOf(u).toLowerCase() === DEMO_HANDLE);
  /* 持久化 DO：已有演示号就跳过，避免每次请求重跑 scrypt */
  if (user && existing._seedInfo?.handle === DEMO_HANDLE) return;

  await mutate(store, (db) => {
    let u = db.users.find((x) => handleOf(x).toLowerCase() === DEMO_HANDLE);
    if (!u) {
      u = {
        id: uid("u_"),
        name: "演示参会者",
        handle: DEMO_HANDLE,
        passcodeHash: hashPass(DEMO_PASS),
        gatherings: ["001", "002"],
        wechatOpenId: "",
        createdAt: new Date().toISOString(),
        note: "seed demo account"
      };
      db.users.push(u);
    } else {
      u.passcodeHash = hashPass(DEMO_PASS);
      const set = new Set([...(u.gatherings || []), "001", "002"]);
      u.gatherings = [...set];
      u.name = u.name || "演示参会者";
    }
    db._seedInfo = {
      handle: DEMO_HANDLE,
      passcode: DEMO_PASS,
      tip: "登录页可用 登录名 demo_caster + 通行码 CAST-DEMO 试用"
    };
  });
}

function issueAccess(db, appRow, gatherings) {
  const passcode = genPasscode();
  const handle = handleOf(appRow);
  let user = db.users.find((u) => handleOf(u).toLowerCase() === handle.toLowerCase());
  if (!user) {
    user = {
      id: uid("u_"),
      name: appRow.name,
      handle,
      passcodeHash: hashPass(passcode),
      gatherings: [],
      wechatOpenId: "",
      createdAt: new Date().toISOString(),
      note: `from application ${appRow.id}`
    };
    db.users.push(user);
  } else {
    user.passcodeHash = hashPass(passcode);
  }
  user.gatherings = [...new Set([...(user.gatherings || []), ...gatherings])];
  user.passcodeIssuedAt = new Date().toISOString();
  return { user, passcode };
}

const app = new Hono();

app.use("*", async (c, next) => {
  if (!c.req.path.startsWith("/api/")) { await next(); return; }
  const configured = secrets(c.env);
  if (configured.sessionSecret.length < 32 || !configured.admins.length) {
    return c.json({ error: "服务配置尚未完成", code: "CONFIGURATION_REQUIRED" }, 503);
  }
  c.header("Cache-Control", "private, no-store");
  const store = getStore(c.env);
  c.set("store", store);
  c.set("secrets", secrets(c.env));
  const sess = readSession(c.req.header("cookie"), secrets(c.env).sessionSecret);
  c.set("session", sess);
  c.set("sessionDirty", false);
  await next();
  if (c.get("sessionDirty")) {
    const secure = cookieSecure(c.env, new URL(c.req.url));
    const body = c.get("session");
    if (!body || Object.keys(body).length === 0) {
      c.header("Set-Cookie", clearSessionCookie({ secure }), { append: true });
    } else {
      c.header(
        "Set-Cookie",
        sessionCookie(body, secrets(c.env).sessionSecret, { secure }),
        { append: true }
      );
    }
  }
});

function setSession(c, next) {
  c.set("session", next || {});
  c.set("sessionDirty", true);
}

function clientIp(c) {
  return c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "unknown";
}

async function currentUser(c) {
  const id = c.get("session")?.userId;
  if (!id) return null;
  const db = await c.get("store").load();
  return db.users.find((u) => u.id === id && handleOf(u).toLowerCase() !== DEMO_HANDLE) || null;
}

function requireAdmin(c) {
  return !!c.get("session")?.adminUser;
}

app.get("/api/health", (c) =>
  c.json({ ok: true, service: "cybercasters", runtime: "cloudflare-workers", time: new Date().toISOString() })
);

async function assetResponse(c, assetPath) {
  if (!c.env.ASSETS) return null;
  const req = assetPath
    ? new Request(new URL(assetPath, c.req.url), c.req.raw)
    : c.req.raw;
  const res = await c.env.ASSETS.fetch(req);
  const type = (res.headers.get("content-type") || "").toLowerCase();
  const path = assetPath || c.req.path || "";
  const isHtml =
    type.includes("text/html") || /\.html?$/i.test(path) || path === "/" || path === "";
  if (!isHtml) return res;
  const headers = new Headers(res.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "public, max-age=0, must-revalidate");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/* Assets html_handling=none 时 / 不会自动落到 index.html；直接回传首页，便于微信抓取 OG */
app.get("/", async (c) => {
  const asset = await assetResponse(c, "/index.html");
  return asset && asset.ok ? asset : c.redirect("/index.html", 302);
});

/* 子页也走 Worker，强制 UTF-8，避免 fetch/SPA 切页中文乱码 */
["/index.html", "/apply.html", "/rag-meetup.html", "/login.html", "/gathering-001.html", "/gathering-002.html", "/process.html", "/admin.html"].forEach((p) => {
  app.get(p, async (c) => {
    const asset = await assetResponse(c, p);
    return asset || c.text("Not Found", 404);
  });
});

app.get("/api/gatherings", (c) => c.json({ gatherings: GATHERINGS.map(g => publicGathering(localizedGathering(g, c.req.query("lang")))) }));

app.get("/api/gatherings/:id", async (c) => {
  const g = GATHERINGS.find((x) => x.id === c.req.param("id"));
  if (!g) return c.json({ error: "未找到该期集会" }, 404);

  const session = c.get("session") || {};
  const user = await currentUser(c);
  const unlocked = canAccessGathering(user, g.id, session);
  const payload = {
    ...publicGathering(localizedGathering(g, c.req.query("lang"))),
    contentLang: c.req.query("lang") === "en" ? "en" : "zh-CN",
    unlocked,
    auth: !!(user || session.adminUser),
    admin: !!session.adminUser,
    user: user
      ? { name: user.name, gatherings: user.gatherings }
      : (session.adminUser
        ? { name: `管理·${session.adminUser}`, gatherings: GATHERINGS.map((x) => x.id), isAdmin: true }
        : null)
  };

  if (unlocked) {
    payload.bodyHtml = gatheringBodyHtml(g.id, c.req.query("lang")) || "<p>正文暂缺</p>";
  } else {
    payload.bodyHtml = null;
    payload.lockReason = user
      ? "你的账号未绑定本期参会资格，如有疑问请联系组织者。"
      : "完整纪要仅对当期参会成员开放，请先登录。";
  }
  c.header("Cache-Control", "private, no-store");
  return c.json(payload);
});

const applyLimiter = limiter({
  scope: "apply",
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: "提交太频繁了，请稍后再试。若是误操作，可直接联系组织者。"
});

app.get("/api/member/spells", async (c) => {
  const user = await currentUser(c);
  const session = c.get("session") || {};
  if (!user && !session.adminUser) return c.json({ error: "需要登录" }, 401);
  const groups = (c.req.query("lang") === "en" ? memberSpellsEN : memberSpells).filter(group => {
    const match = String(group.src || "").match(/gathering-(\d+)\.html/);
    return match && canAccessGathering(user, match[1], session);
  });
  c.header("Cache-Control", "private, no-store");
  return c.json({ groups });
});

app.post("/api/apply", applyLimiter, async (c) => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "无效请求" }, 400);
  }

  if (safeText(body.website, 100)) {
    return c.json({ error: "提交未通过校验" }, 400);
  }

  const name = safeText(body.name, 40);
  const contact = safeText(body.contact, 80);
  const intentDates = safeText(body.intentDates, 200);
  const message = safeText(body.message, 800);

  if (!name) {
    return c.json({ error: "请填写称呼" }, 400);
  }
  if (name.length < 2) {
    return c.json({ error: "称呼太短了，写两个字以上吧" }, 400);
  }
  if (!message) {
    return c.json({ error: "请填写想交流的方向" }, 400);
  }

  const sessionKey = intentSessionKey(intentDates);
  let handle;
  let rowId;
  try {
    await mutate(c.get("store"), (db) => {
      const samePending = (a) =>
        a.name === name &&
        a.status === "pending" &&
        intentSessionKey(a.intentDates) === sessionKey;
      if (db.applications.some(samePending)) {
        const err = new Error("DUP");
        err.code = "DUP";
        throw err;
      }
      handle = genHandle(db, name);
      const row = {
        id: uid("app_"),
        name,
        handle,
        contact,
        intentDates,
        message,
        status: "pending",
        createdAt: new Date().toISOString(),
        meta: {
          ip: clientIp(c),
          ua: safeText(c.req.header("user-agent"), 200)
        }
      };
      rowId = row.id;
      db.applications.push(row);
    });
  } catch (e) {
    if (e && e.code === "DUP") {
      return c.json({ error: "你已有该场活动的待审核申请，请耐心等待" }, 409);
    }
    throw e;
  }

  return c.json({
    ok: true,
    id: rowId,
    handle,
    message: `报名已提交。你的登录名是「${handle}」，请先记下；审核通过后组织者会私下发通行码，两者搭配即可查阅纪要。`
  });
});

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 8;

app.post("/api/auth/login", async (c) => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "无效请求" }, 400);
  }
  const handle = safeText(body.handle || body.wechat, 40);
  const passcode = safeText(body.passcode, 32);
  if (!handle || !passcode) {
    return c.json({ error: "请填写登录名与通行码" }, 400);
  }

  const failKey = `login-fail:${clientIp(c)}`;
  const probe = hit(failKey, { windowMs: LOGIN_WINDOW_MS, max: LOGIN_MAX_FAILS });
  if (!probe.allowed) {
    c.header("Retry-After", String(probe.retryAfterSec));
    return c.json(
      {
        error: `尝试次数过多，请 ${Math.ceil(probe.retryAfterSec / 60)} 分钟后再试`,
        retryAfterSec: probe.retryAfterSec
      },
      429
    );
  }

  const db = await c.get("store").load();
  const user = db.users.find((u) => handleOf(u).toLowerCase() === handle.toLowerCase());
  if (handle.toLowerCase() === DEMO_HANDLE || !user || !verifyPass(passcode, user.passcodeHash)) {
    return c.json({ error: "登录名或通行码不正确" }, 401);
  }

  reset(failKey);
  setSession(c, { ...c.get("session"), userId: user.id });
  return c.json({
    ok: true,
    user: { name: user.name, handle: handleOf(user), gatherings: user.gatherings }
  });
});

app.post("/api/auth/logout", (c) => {
  setSession(c, {});
  return c.json({ ok: true });
});

app.get("/api/auth/me", async (c) => {
  const { wechatAppId, wechatAppSecret } = c.get("secrets");
  const wechatOAuth = !!(wechatAppId && wechatAppSecret);
  const session = c.get("session") || {};
  const user = await currentUser(c);
  if (user) {
    return c.json({
      auth: true,
      admin: session.adminUser ? { username: session.adminUser } : null,
      user: { name: user.name, handle: handleOf(user), gatherings: user.gatherings },
      wechatOAuth
    });
  }
  if (session.adminUser) {
    return c.json({
      auth: true,
      admin: { username: session.adminUser },
      user: {
        name: `管理·${session.adminUser}`,
        handle: session.adminUser,
        gatherings: GATHERINGS.map((g) => g.id),
        isAdmin: true
      },
      wechatOAuth
    });
  }
  return c.json({ auth: false, admin: null, user: null, wechatOAuth });
});

app.get("/api/auth/wechat", (c) => {
  const { wechatAppId, wechatAppSecret, publicBase } = c.get("secrets");
  if (!wechatAppId || !wechatAppSecret) {
    return c.json(
      {
        error: "尚未配置微信开放平台",
        tip: "当前请使用「登录名 + 通行码」登录。"
      },
      501
    );
  }
  const base = publicBase || new URL(c.req.url).origin;
  const redirect = encodeURIComponent(`${base}/api/auth/wechat/callback`);
  const state = randomBytes(8).toString("hex");
  setSession(c, { ...c.get("session"), wxState: state });
  const url =
    `https://open.weixin.qq.com/connect/qrconnect?appid=${wechatAppId}` +
    `&redirect_uri=${redirect}&response_type=code&scope=snsapi_login&state=${state}#wechat_redirect`;
  return c.redirect(url);
});

app.get("/api/auth/wechat/callback", async (c) => {
  try {
    const { wechatAppId, wechatAppSecret } = c.get("secrets");
    if (!wechatAppId || !wechatAppSecret) {
      return c.redirect("/login.html?err=wechat_unconfigured");
    }
    const code = c.req.query("code");
    const state = c.req.query("state");
    if (!code || state !== c.get("session")?.wxState) {
      return c.redirect("/login.html?err=wechat_state");
    }
    const tokenUrl =
      `https://api.weixin.qq.com/sns/oauth2/access_token?appid=${wechatAppId}` +
      `&secret=${wechatAppSecret}&code=${code}&grant_type=authorization_code`;
    const tokenRes = await fetch(tokenUrl);
    const token = await tokenRes.json();
    if (!token.openid) {
      return c.redirect("/login.html?err=wechat_token");
    }

    const db = await c.get("store").load();
    const user = db.users.find((u) => u.wechatOpenId === token.openid);
    if (!user) {
      setSession(c, { ...c.get("session"), pendingOpenId: token.openid, wxState: undefined });
      return c.redirect("/login.html?bind=1");
    }
    setSession(c, { userId: user.id });
    return c.redirect("/gathering-002.html");
  } catch (e) {
    console.error(e);
    return c.redirect("/login.html?err=wechat_fail");
  }
});

app.post("/api/auth/bind-wechat", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "需要登录", code: "AUTH_REQUIRED" }, 401);
  const openId = c.get("session")?.pendingOpenId;
  if (!openId) return c.json({ error: "没有待绑定的微信会话" }, 400);

  await mutate(c.get("store"), (db) => {
    const u = db.users.find((x) => x.id === user.id);
    if (u) u.wechatOpenId = openId;
  });
  const sess = { ...c.get("session") };
  delete sess.pendingOpenId;
  setSession(c, sess);
  return c.json({ ok: true });
});

app.get("/api/gatherings/:id/comments", async (c) => {
  const session = c.get("session") || {};
  const user = await currentUser(c);
  if (!user && !session.adminUser) return c.json({ error: "需要登录", code: "AUTH_REQUIRED" }, 401);
  if (!canAccessGathering(user, c.req.param("id"), session)) {
    return c.json({ error: "仅当期参会成员可查看留言" }, 403);
  }
  const db = await c.get("store").load();
  const list = db.comments
    .filter((x) => x.gatheringId === c.req.param("id"))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((x) => ({
      id: x.id,
      authorName: x.authorName,
      body: x.body,
      createdAt: x.createdAt
    }));
  return c.json({ comments: list });
});

app.post("/api/gatherings/:id/comments", async (c) => {
  const session = c.get("session") || {};
  const user = await currentUser(c);
  if (!user && !session.adminUser) return c.json({ error: "需要登录", code: "AUTH_REQUIRED" }, 401);
  if (!canAccessGathering(user, c.req.param("id"), session)) {
    return c.json({ error: "仅当期参会成员可留言" }, 403);
  }
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "无效请求" }, 400);
  }
  const text = safeText(body.body, 1000);
  if (!text) return c.json({ error: "留言不能为空" }, 400);
  const authorName = user ? user.name : `管理·${session.adminUser}`;
  const userId = user ? user.id : `admin:${session.adminUser}`;
  let comment;
  await mutate(c.get("store"), (db) => {
    comment = {
      id: uid("cmt_"),
      gatheringId: c.req.param("id"),
      userId,
      authorName,
      body: text,
      createdAt: new Date().toISOString()
    };
    db.comments.push(comment);
  });
  return c.json({
    ok: true,
    comment: {
      id: comment.id,
      authorName: comment.authorName,
      body: comment.body,
      createdAt: comment.createdAt
    }
  });
});

const APPLY_STATUSES = ["pending", "approved", "rejected"];

function applyStatusLabel(s) {
  if (s === "approved") return "已通过";
  if (s === "rejected") return "已驳回";
  return "";
}
const adminLimiter = limiter({ scope: "admin", windowMs: 10 * 60 * 1000, max: 200 });
const ADMIN_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_LOGIN_MAX_FAILS = 8;

app.post("/api/admin/login", async (c) => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "无效请求" }, 400);
  }
  const username = safeText(body.username || body.user || body.handle, 40);
  const password = safeText(body.password || body.pass, 64);
  if (!username || !password) {
    return c.json({ error: "请填写账号与密码" }, 400);
  }

  const failKey = `admin-login-fail:${clientIp(c)}`;
  const probe = hit(failKey, { windowMs: ADMIN_LOGIN_WINDOW_MS, max: ADMIN_LOGIN_MAX_FAILS });
  if (!probe.allowed) {
    c.header("Retry-After", String(probe.retryAfterSec));
    return c.json(
      {
        error: `尝试次数过多，请 ${Math.ceil(probe.retryAfterSec / 60)} 分钟后再试`,
        retryAfterSec: probe.retryAfterSec
      },
      429
    );
  }

  const admin = findAdmin(c.env, username, password);
  if (!admin) {
    return c.json({ error: "账号或密码不正确" }, 401);
  }

  reset(failKey);
  setSession(c, { ...c.get("session"), adminUser: admin.username });
  return c.json({ ok: true, admin: { username: admin.username } });
});

app.post("/api/admin/logout", async (c) => {
  const sess = { ...c.get("session") };
  delete sess.adminUser;
  setSession(c, sess);
  return c.json({ ok: true });
});

app.get("/api/admin/me", async (c) => {
  const username = c.get("session")?.adminUser || null;
  return c.json({ auth: !!username, admin: username ? { username } : null });
});

app.use("/api/admin/*", adminLimiter);

app.get("/api/admin/applications", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  const db = await c.get("store").load();
  const status = safeText(c.req.query("status"), 20);
  const q = safeText(c.req.query("q"), 40).toLowerCase();

  let rows = db.applications.slice().reverse();
  if (APPLY_STATUSES.includes(status)) rows = rows.filter((a) => a.status === status);
  if (q) {
    rows = rows.filter((a) =>
      `${a.name} ${handleOf(a)} ${a.contact || ""} ${a.intentDates || ""} ${a.message || ""}`
        .toLowerCase()
        .includes(q)
    );
  }

  const counts = { all: db.applications.length };
  for (const s of APPLY_STATUSES) {
    counts[s] = db.applications.filter((a) => a.status === s).length;
  }

  return c.json({
    applications: rows.map((a) => adminApplication(a, findUserByApp(db, a))),
    counts
  });
});

app.get("/api/admin/applications.csv", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  const db = await c.get("store").load();
  const cell = (v) => {
    let s = String(v == null ? "" : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const header = [
    "提交时间", "称呼", "登录名", "联系方式",
    "最近一期", "是否参加", "日期", "时段", "地点", "补充说明", "交流方向",
    "状态", "审批时间", "可见期次"
  ];
  const lines = [header.map(cell).join(",")];
  for (const a of db.applications) {
    const p = parseIntent(a.intentDates);
    lines.push(
      [
        formatChinaTime(a.createdAt),
        a.name,
        handleOf(a),
        a.contact || "",
        p.nextLabel || "",
        p.joinNext || "",
        p.period || "",
        p.slot || "",
        p.area || "",
        p.note || p.legacy || "",
        a.message || "",
        applyStatusLabel(a.status),
        formatChinaTime(a.approvedAt),
        (a.issuedGatherings || []).join(" ")
      ]
        .map(cell)
        .join(",")
    );
  }
  return new Response("\uFEFF" + lines.join("\r\n"), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="applications-${Date.now()}.csv"`
    }
  });
});

app.post("/api/admin/applications/:id/approve", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  let body = {};
  try {
    body = await c.req.json();
  } catch {
    /* empty body ok */
  }
  const gatherings = Array.isArray(body.gatherings) ? body.gatherings.map(String) : [];

  let result;
  try {
    await mutate(c.get("store"), (db) => {
      const appRow = db.applications.find((a) => a.id === c.req.param("id"));
      if (!appRow) {
        const err = new Error("NF");
        err.code = "NF";
        throw err;
      }
      if (appRow.status === "approved") {
        const err = new Error("DONE");
        err.code = "DONE";
        throw err;
      }
      const { user, passcode } = issueAccess(db, appRow, gatherings);
      appRow.status = "approved";
      appRow.approvedAt = new Date().toISOString();
      appRow.issuedGatherings = user.gatherings;
      result = {
        ok: true,
        name: user.name,
        handle: handleOf(user),
        passcode,
        gatherings: user.gatherings
      };
    });
  } catch (e) {
    if (e.code === "NF") return c.json({ error: "申请不存在" }, 404);
    if (e.code === "DONE") return c.json({ error: "已审批过，如需换码请用「重发通行码」" }, 400);
    throw e;
  }
  return c.json(result);
});

app.post("/api/admin/applications/:id/reissue", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  let result;
  try {
    await mutate(c.get("store"), (db) => {
      const appRow = db.applications.find((a) => a.id === c.req.param("id"));
      if (!appRow) {
        const err = new Error("NF");
        err.code = "NF";
        throw err;
      }
      if (appRow.status !== "approved") {
        const err = new Error("BAD");
        err.code = "BAD";
        throw err;
      }
      const { user, passcode } = issueAccess(db, appRow, appRow.issuedGatherings || []);
      appRow.issuedGatherings = user.gatherings;
      result = {
        ok: true,
        name: user.name,
        handle: handleOf(user),
        passcode,
        gatherings: user.gatherings
      };
    });
  } catch (e) {
    if (e.code === "NF") return c.json({ error: "申请不存在" }, 404);
    if (e.code === "BAD") return c.json({ error: "只有已通过的申请才能重发通行码" }, 400);
    throw e;
  }
  return c.json(result);
});

app.post("/api/admin/applications/:id/permissions", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  let body = {};
  try {
    body = await c.req.json();
  } catch {
    /* empty */
  }
  const gatherings = Array.isArray(body.gatherings) ? body.gatherings.map(String) : null;
  if (!gatherings) return c.json({ error: "需要 gatherings 数组" }, 400);

  let result;
  try {
    await mutate(c.get("store"), (db) => {
      const appRow = db.applications.find((a) => a.id === c.req.param("id"));
      if (!appRow) {
        const err = new Error("NF");
        err.code = "NF";
        throw err;
      }

      let passcode = null;
      let user = findUserByApp(db, appRow);

      if (appRow.status !== "approved") {
        const issued = issueAccess(db, appRow, []);
        user = issued.user;
        passcode = issued.passcode;
        appRow.status = "approved";
        appRow.approvedAt = new Date().toISOString();
        appRow.rejectedAt = null;
        appRow.rejectReason = "";
      } else if (!user) {
        const issued = issueAccess(db, appRow, []);
        user = issued.user;
        passcode = issued.passcode;
      }

      user.gatherings = [...new Set(gatherings)];
      appRow.issuedGatherings = user.gatherings;
      result = {
        ok: true,
        name: user.name,
        handle: handleOf(user),
        passcode,
        gatherings: user.gatherings
      };
    });
  } catch (e) {
    if (e.code === "NF") return c.json({ error: "申请不存在" }, 404);
    throw e;
  }
  return c.json(result);
});

app.post("/api/admin/applications/:id/reject", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  let body = {};
  try {
    body = await c.req.json();
  } catch {
    /* ok */
  }
  let application;
  try {
    await mutate(c.get("store"), (db) => {
      const appRow = db.applications.find((a) => a.id === c.req.param("id"));
      if (!appRow) {
        const err = new Error("NF");
        err.code = "NF";
        throw err;
      }
      if (appRow.status === "approved") {
        const err = new Error("BAD");
        err.code = "BAD";
        throw err;
      }
      appRow.status = "rejected";
      appRow.rejectedAt = new Date().toISOString();
      appRow.rejectReason = safeText(body.reason, 200);
      application = adminApplication(appRow);
    });
  } catch (e) {
    if (e.code === "NF") return c.json({ error: "申请不存在" }, 404);
    if (e.code === "BAD") return c.json({ error: "已通过的申请不能直接驳回" }, 400);
    throw e;
  }
  return c.json({ ok: true, application });
});

app.delete("/api/admin/applications", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  const status = safeText(c.req.query("status"), 20);
  if (status && !APPLY_STATUSES.includes(status)) {
    return c.json({ error: "无效状态" }, 400);
  }
  let deleted = 0;
  let remaining = 0;
  await mutate(c.get("store"), (db) => {
    const before = db.applications.length;
    if (status) {
      db.applications = db.applications.filter((a) => a.status !== status);
    } else {
      db.applications = [];
    }
    remaining = db.applications.length;
    deleted = before - remaining;
  });
  return c.json({ ok: true, deleted, remaining });
});

app.delete("/api/admin/applications/:id", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  try {
    await mutate(c.get("store"), (db) => {
      const idx = db.applications.findIndex((a) => a.id === c.req.param("id"));
      if (idx < 0) {
        const err = new Error("NF");
        err.code = "NF";
        throw err;
      }
      db.applications.splice(idx, 1);
    });
  } catch (e) {
    if (e && e.code === "NF") return c.json({ error: "申请不存在" }, 404);
    throw e;
  }
  return c.json({ ok: true, deleted: 1 });
});

app.get("/api/admin/users", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  const db = await c.get("store").load();
  return c.json({
    users: db.users.map((u) => ({
      id: u.id,
      name: u.name,
      handle: handleOf(u),
      gatherings: u.gatherings || [],
      createdAt: u.createdAt,
      passcodeIssuedAt: u.passcodeIssuedAt || null
    }))
  });
});

app.post("/api/admin/users/:id/gatherings", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "无效请求" }, 400);
  }
  const gatherings = Array.isArray(body.gatherings) ? body.gatherings.map(String) : null;
  if (!gatherings) return c.json({ error: "需要 gatherings 数组" }, 400);

  let userOut;
  try {
    await mutate(c.get("store"), (db) => {
      const user = db.users.find((u) => u.id === c.req.param("id"));
      if (!user) {
        const err = new Error("NF");
        err.code = "NF";
        throw err;
      }
      user.gatherings = gatherings;
      userOut = { id: user.id, handle: handleOf(user), gatherings: user.gatherings };
    });
  } catch (e) {
    if (e.code === "NF") return c.json({ error: "用户不存在" }, 404);
    throw e;
  }
  return c.json({ ok: true, user: userOut });
});

/* ── 每期活动「引玉人」征集：公开查询 / 提交 / 附议 ── */
const sparkSubmitLimiter = limiter({
  scope: "spark-submit",
  windowMs: 60 * 60 * 1000,
  max: 6,
  message: "提交太频繁了，请稍后再试。如有补充，可直接联系组织者。"
});

const sparkVoteLimiter = limiter({
  scope: "spark-vote",
  windowMs: 10 * 60 * 1000,
  max: 40,
  message: "操作太频繁了，稍后再试吧。"
});

app.get("/api/sparks", async (c) => {
  const db = await c.get("store").load();
  const voterId = c.req.header("x-cc-voter") || c.req.query("voterId") || "";
  const voterHash = hashVoterKey(voterId, clientIp(c));
  return c.json(buildPublicSparksPayload(db, voterHash));
});

app.post("/api/sparks", sparkSubmitLimiter, async (c) => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "无效请求" }, 400);
  }

  let rowId;
  let mode;
  try {
    await mutate(c.get("store"), (db) => {
      const checked = validatePublicSparkInput(body, db.sparkConfig);
      if (checked.error) {
        const err = new Error(checked.error);
        err.code = "VAL";
        err.status = checked.status || 400;
        throw err;
      }
      const d = checked.data;
      const dup = db.sparks.some(
        (s) => s.status === "pending" && s.speakerName === d.speakerName && s.topic === d.topic
      );
      if (dup) {
        const err = new Error("DUP");
        err.code = "DUP";
        throw err;
      }
      const now = new Date().toISOString();
      const row = {
        id: uid("spk_"),
        ...d,
        status: "pending",
        votes: 0,
        voterKeys: [],
        createdAt: now,
        updatedAt: now,
        reviewedAt: null,
        adminNote: "",
        meta: {
          ip: clientIp(c),
          ua: safeText(c.req.header("user-agent"), 200)
        }
      };
      rowId = row.id;
      mode = d.mode;
      db.sparks.push(row);
    });
  } catch (e) {
    if (e && e.code === "VAL") return c.json({ error: e.message }, e.status || 400);
    if (e && e.code === "DUP") return c.json({ error: "这条引玉人提案已在待审核队列中，无需重复提交。" }, 409);
    throw e;
  }

  return c.json({
    ok: true,
    id: rowId,
    message: mode === "nominate"
      ? "推荐已收到！组织者会尽快联系确认，审核通过后该议题将展示在首页候选议题墙。"
      : "自荐已收到！组织者会尽快联系确认，审核通过后你的议题将展示在首页候选议题墙供大家附议。"
  });
});

app.post("/api/sparks/:id/vote", sparkVoteLimiter, async (c) => {
  let body = {};
  try {
    body = await c.req.json();
  } catch {
    /* empty body ok */
  }
  const voterId = (body && body.voterId) || c.req.header("x-cc-voter") || "";
  const voterHash = hashVoterKey(voterId, clientIp(c));

  let out;
  try {
    await mutate(c.get("store"), (db) => {
      const row = db.sparks.find((s) => s.id === c.req.param("id"));
      if (!row || row.status !== "shortlisted") {
        const err = new Error("NF");
        err.code = "NF";
        throw err;
      }
      if (!Array.isArray(row.voterKeys)) row.voterKeys = [];
      const idx = row.voterKeys.indexOf(voterHash);
      let voted;
      if (idx >= 0) {
        row.voterKeys.splice(idx, 1);
        voted = false;
      } else {
        row.voterKeys.push(voterHash);
        voted = true;
      }
      row.votes = row.voterKeys.length;
      out = { ok: true, id: row.id, votes: row.votes, voted };
    });
  } catch (e) {
    if (e && e.code === "NF") return c.json({ error: "未找到该公开候选议题" }, 404);
    throw e;
  }
  return c.json(out);
});

/* ── 管理端：引玉人征集审核、配置与导出 ── */
app.get("/api/admin/sparks", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  const db = await c.get("store").load();
  const status = safeText(c.req.query("status"), 20);
  const q = safeText(c.req.query("q"), 60).toLowerCase();

  let rows = db.sparks.slice().reverse();
  if (SPARK_STATUSES.includes(status)) rows = rows.filter((s) => s.status === status);
  if (q) {
    rows = rows.filter((s) =>
      `${s.speakerName} ${s.recommenderName || ""} ${s.contact || ""} ${s.issue || ""} ${s.topic || ""} ${s.summary || ""} ${s.adminNote || ""}`
        .toLowerCase()
        .includes(q)
    );
  }

  const counts = { all: db.sparks.length };
  for (const s of SPARK_STATUSES) {
    counts[s] = db.sparks.filter((x) => x.status === s).length;
  }

  return c.json({
    sparks: rows.map(adminSpark),
    counts,
    config: normalizeSparkConfig(db.sparkConfig)
  });
});

app.get("/api/admin/sparks.csv", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  const db = await c.get("store").load();
  const csv = buildSparksCsv(db.sparks, formatChinaTime);
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="sparks-${Date.now()}.csv"`
    }
  });
});

app.post("/api/admin/sparks", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "无效请求" }, 400);
  }
  let created;
  try {
    await mutate(c.get("store"), (db) => {
      const checked = validateAdminSparkInput(body, db.sparkConfig);
      if (checked.error) {
        const err = new Error(checked.error);
        err.code = "VAL";
        err.status = checked.status || 400;
        throw err;
      }
      const now = new Date().toISOString();
      const row = {
        id: uid("spk_"),
        ...checked.data,
        votes: 0,
        voterKeys: [],
        createdAt: now,
        updatedAt: now,
        reviewedAt: checked.data.status === "pending" ? null : now,
        meta: { createdBy: c.get("session")?.adminUser || "admin" }
      };
      db.sparks.push(row);
      created = adminSpark(row);
    });
  } catch (e) {
    if (e && e.code === "VAL") return c.json({ error: e.message }, e.status || 400);
    throw e;
  }
  return c.json({ ok: true, spark: created });
});

app.post("/api/admin/sparks/config", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  let body = {};
  try {
    body = await c.req.json();
  } catch {
    /* empty ok */
  }
  let config;
  await mutate(c.get("store"), (db) => {
    db.sparkConfig = normalizeSparkConfig({
      ...db.sparkConfig,
      ...(body || {})
    });
    config = db.sparkConfig;
  });
  return c.json({ ok: true, config });
});

app.post("/api/admin/sparks/:id/status", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  let body = {};
  try {
    body = await c.req.json();
  } catch {
    /* empty ok */
  }
  let updated;
  try {
    await mutate(c.get("store"), (db) => {
      const row = db.sparks.find((s) => s.id === c.req.param("id"));
      if (!row) {
        const err = new Error("NF");
        err.code = "NF";
        throw err;
      }
      if (body.status != null) {
        const nextStatus = safeText(body.status, 20);
        if (!SPARK_STATUSES.includes(nextStatus)) {
          const err = new Error("无效状态");
          err.code = "VAL";
          throw err;
        }
        row.status = nextStatus;
        row.reviewedAt = nextStatus === "pending" ? null : new Date().toISOString();
      }
      if (body.mode != null && SPARK_MODES.includes(safeText(body.mode, 20))) {
        row.mode = safeText(body.mode, 20);
      }
      if (body.issue != null) row.issue = safeText(body.issue, 30) || row.issue;
      if (body.speakerName != null) {
        const v = safeText(body.speakerName, 40);
        if (v) row.speakerName = v;
      }
      if (body.recommenderName != null) row.recommenderName = safeText(body.recommenderName, 40);
      if (body.contact != null) row.contact = safeText(body.contact, 80);
      if (body.topic != null) {
        const v = safeText(body.topic, 120);
        if (v) row.topic = v;
      }
      if (body.summary != null) row.summary = safeText(body.summary, 1000);
      if (body.format != null && SPARK_FORMATS.includes(safeText(body.format, 30))) {
        row.format = safeText(body.format, 30);
      }
      if (body.duration != null && SPARK_DURATIONS.includes(safeText(body.duration, 20))) {
        row.duration = safeText(body.duration, 20);
      }
      if (body.supportNeeded != null) row.supportNeeded = safeText(body.supportNeeded, 300);
      if (body.adminNote != null) row.adminNote = safeText(body.adminNote, 300);

      row.votes = voteCountOf(row);
      row.updatedAt = new Date().toISOString();
      updated = adminSpark(row);
    });
  } catch (e) {
    if (e && e.code === "NF") return c.json({ error: "未找到该引玉人记录" }, 404);
    if (e && e.code === "VAL") return c.json({ error: e.message }, 400);
    throw e;
  }
  return c.json({ ok: true, spark: updated });
});

app.delete("/api/admin/sparks/:id", async (c) => {
  if (!requireAdmin(c)) return c.json({ error: "请先登录管理账号" }, 403);
  try {
    await mutate(c.get("store"), (db) => {
      const idx = db.sparks.findIndex((s) => s.id === c.req.param("id"));
      if (idx < 0) {
        const err = new Error("NF");
        err.code = "NF";
        throw err;
      }
      db.sparks.splice(idx, 1);
    });
  } catch (e) {
    if (e && e.code === "NF") return c.json({ error: "未找到该引玉人记录" }, 404);
    throw e;
  }
  return c.json({ ok: true });
});

app.notFound(async (c) => {
  if (c.req.path.startsWith("/api/")) {
    return c.json({ error: "未找到接口" }, 404);
  }
  /* 非 API：交给 Assets（若绑定存在）；HTML 强制带 charset，避免移动端闪乱码 */
  const asset = await assetResponse(c);
  if (asset) return asset;
  return c.text("Not Found", 404);
});

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "服务器错误" }, 500);
});

export default {
  fetch: app.fetch
};

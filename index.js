/**
 * aux：给模型读上下文水位，顺带给时钟文件续行，按周期提醒换会话。
 *
 * 四件事：
 *   1. 每个 turn 的第一步注入一条水位读数；占比跨过档位线时各额外注入一次对应提醒
 *      （同一个会话里每档只提醒一次）：
 *        - handoverPercent（默认 50）：该写交接了；
 *        - compactSoonPercent（默认 75）：快到折叠线了；
 *        - nearlyFullPercent（默认 90）：该换新会话了；
 *        - ledgerPercent（默认 50）：顺带把这一场的结论落进长期记忆。
 *      前三档是提醒阶梯，**百分比填 0 就是关掉那一档**。三档各有一个「写交接」勾
 *      （handoverTemplateEnabled / compactSoonHandoverEnabled / nearlyFullHandoverEnabled）：
 *      勾只决定**这一档要不要写/更新交接文件**，不决定提醒发不发——百分比大于 0 时
 *      三档的提醒照发，不勾只是注入里不出现「已生成 / 已更新」。
 *      ledgerPercent 是**独立一档**：不挂在交接档上，也不参与前三档的递增阶梯，
 *      只注入「顺带把这一场的结论落进长期记忆。」那一句，不落任何文件；填 0 = 关闭。
 *      关掉的档（百分比为 0）整档不注入，也不占掉它的「每会话一次」名额，
 *      其它档位/读数/时钟/换新提醒一概不受影响。之后重新打开、水位又已经在线，会补发那一次。
 *      「落进长期记忆」那句不探测 mnemon 在不在（mnemon 是唯一可选的插件依赖）。
 *
 *      三档写的是**同一份交接文件**（只写文件，不塞进注入正文）：
 *      写在 clockFile 同目录，文件名 `交接-<yyyy-MM-dd>-<会话 id 后 8 位>.md`。
 *        - 交接档（首次写）：文件不存在就按五段模板新建（保留 `flag: 'wx'` 语义），
 *          注入里追加一行 `模板已生成：<绝对路径>`；已存在就**不新建、不改内容**，
 *          注入里追加 `交接已存在：<绝对路径>`——它本来就是首次写，跨线重复不重复写。
 *        - 折叠 / 用完档（更新）：文件不存在就按五段模板新建（同样说「模板已生成」，
 *          免得交接档没勾时文件整个缺失）；已存在就往末尾追加一段更新块
 *          `## 更新 · <档位>%（HH:mm）`，注入里追加 `交接已更新：<绝对路径>`。
 *      同一天同一场只该有一份交接，所以后两档是「更新」而不是「新建」。
 *      范围外的会话不注入，也就不写文件。
 *   2. 按 clockIntervalHours 往 clockFile 追加一行 `YYYY-MM-DD HH:mm`，能读到水位时
 *      追加 ` 上下文 NN%`；进程启动时先补写一行。
 *   3. 换新提醒：**每次 pre-step 都检查**（不限第几步）；周期三选一（`rotateReminderMode`）：
 *      - interval：距上次提醒满 `rotateReminderDays` 天（1–365）；
 *      - weekly：上次提醒之后最近的、落在 `rotateReminderWeekday`（0=周日…6=周六）的自然日到了；
 *      - monthly：上次提醒之后最近的、`rotateReminderDayOfMonth`（1–28）那个自然日到了。
 *      「周几 / 几号」按 `timeZone` 算本地日期。从未提醒过（第一次运行）→ 立刻提醒。
 *      到期就注入一次，并把时间写进 `%USERPROFILE%\.dsh\aux-state.json`；关机期间错过的那次，
 *      下次打开的第一轮会补上，而且只补一次（写完时间就不到期了）。到点那一拍还会**另外**往
 *      clockFile 写一行 `YYYY-MM-DD HH:mm · 该换会话`（能读到水位就再带 ` 上下文 NN%`）——
 *      这行跟按 clockIntervalHours 写的常规时钟行是两回事，互不覆盖、也不去重。
 *   4. 换新本身不在这里做：插件只提醒，动作交给外置脚本
 *      `tools/rotate-qq-session.mjs`，所以本插件不读不写 qqbot 的任何存储。
 *
 * 生效范围（scopeSessions）是**全局**的，管上面所有注入，不只换新提醒：
 *   空数组 = 所有会话都收；非空时只有会话 id 等于某一项、或以某一项开头的会话才收。
 *   判定排在 pre-step 的最前面：不在范围里就直接返回，**一条都不注入**（连读数也不发），
 *   也不推进读数门限、已提醒档位、换新提醒状态，免得范围外的会话把状态推着走。
 *   时钟行不受影响——它按 clockIntervalHours 照常写，跟会话无关。
 *   跳过时往诊断日志写一行 `skip scope session=<id>`，方便排查「这个会话怎么没读数」。
 *
 * 设置有两层：
 *   - cordis.patch.yml 里的 config 是出厂默认；
 *   - `%USERPROFILE%\.dsh\aux-settings.json` 是用户在设置页保存的那一份，优先于 patch。
 *     每次 pre-step 与时钟 tick 前都会看一眼这个文件的 mtime，变了就重读，所以保存后不用重启。
 *
 * 注入方式照抄 @deepseek-ai/dsh-time-context：在 agent/pre-step 里往
 * decision.messages 追加一条 source.kind 为本插件名的用户消息，durable、可回溯。
 *
 * webServer 是可选的：有的 profile 不装它。路由改成运行时探测 ctx.get('webServer')，
 * 拿不到就只跳过 HTTP 接口，水位与时钟照常。
 */
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  LATEST_COPY_NAME,
  dayFileName,
  renderFileHeader,
  renderSessionSection,
  renderUpdateBlock,
  resolveHandoverDir,
  sessionMarker,
  sessionSectionText,
} from './lib/handover.js';
import { isRotateDue } from './lib/rotate-schedule.js';
import {
  DEFAULT_SETTINGS,
  inScope,
  normalizeSettings,
  readSettings,
  writeSettings,
} from './lib/settings.js';

export const name = 'aux';

/** 必需的服务：agent 注册表（pre-step 事件）与 token 计量。webServer 走运行时探测，不在这里。 */
export const inject = ['agents', 'tokenMeter'];

/**
 * 刻意不声明 Config、也不 import 任何 @deepseek-ai 包。
 *
 * 这个插件是从工作区 link/junction 进 profile 的：Node 解析裸 import 时按真实路径
 * (G:\...) 往上找 node_modules，那里没有 @deepseek-ai，于是加载阶段直接失败，
 * 而且不会留下任何可见报错。所以保持自包含——只用 node 内置模块和相对导入；
 * 配置校验与回落交给 lib/settings.js 的 normalizeSettings。
 */

/**
 * 三档提醒：每一档一句自己的话，语义各不相同。
 *
 * 文案里的 X 是**当前占比**，不是阈值本身——同一档线在一次会话里只会被跨过一次。
 *
 * 这里只有 `percentKey`：**该百分比为 0 就表示这一档关闭**，整档跳过（不注入、不写文件）。
 * 每一档还有一个「写交接」勾（`handoverKey`），但它**只管写/更新交接文件**，不决定提醒
 * 发不发：百分比大于 0 时提醒照发，勾没勾只影响注入里出不出现「已生成 / 已更新」。
 * `writeMode` 决定这一档的写盘动作：
 *   - 'create'（交接档）：文件不存在才新建；已存在就不动，注入里说「交接已存在」；
 *   - 'update'（折叠 / 用完档）：不存在就先按模板新建，存在就追加一段更新块。
 * 关掉的档不占掉它的一次性名额；其它档位不受影响。
 *
 * 「写长期记忆」不在这张表里：它是独立一档（ledgerPercent），在循环后面单独判断，
 * 只注入一句话、不落文件，也不跟交接档绑定。
 */
const REMINDERS = Object.freeze([
  {
    key: 'handover',
    percentKey: 'handoverPercent',
    handoverKey: 'handoverTemplateEnabled',
    writeMode: 'create',
    text: (percent) =>
      `上下文 ${percent}%：该收尾了——交接（这一场的结论）、长期记忆（值得以后翻的）、技能（今天学到的），三样过一遍。`,
  },
  {
    key: 'compactSoon',
    percentKey: 'compactSoonPercent',
    handoverKey: 'compactSoonHandoverEnabled',
    writeMode: 'update',
    text: (percent) => `上下文 ${percent}%：快到折叠线了。折叠只留摘要，细节会丢；重要结论先落盘。`,
  },
  {
    key: 'nearlyFull',
    percentKey: 'nearlyFullPercent',
    handoverKey: 'nearlyFullHandoverEnabled',
    writeMode: 'update',
    text: (percent) => `上下文 ${percent}%：快满了，该换新会话了。`,
  },
]);

/** 写长期记忆这一档的注入文案：只有这一句，不探测 mnemon 在不在，也不落任何文件。 */
const LEDGER_REMINDER_TEXT = '顺带把这一场的结论落进长期记忆。';

/**
 * 翻技能提醒：水位到点就注入一句，提醒去看「怎么说话」那份技能。
 * 每档每会话只说一次，名额跟其它档位分开记（key 不能重名）。
 *
 * **注意这一组没有「填 0 = 关闭」的约定**——上面 REMINDERS 才有；这里 percent
 * 就是触发水位。0.1 表示会话一开始（水位 ≥ 1% 时）就触发一次。
 * 想关掉整组就把 SKILL_REMINDERS 清空，别指望填 0。
 * 想改档位直接改这里的 percent。
 */
const SKILL_REMINDERS = Object.freeze([
  {
    key: 'skillStart',
    percent: 0.1,
    text: '开场给说话定个调：不铺垫、不复述问题；判断先给，没看法就说没看法；别为了让对方舒服把真问题吞掉。先读完再开口。要细的翻一下自己那份说话技能；看不懂的梗查 meme-lookup；拿不准就先查目录再答。',
  },
  // 每 20% 再提一次（2026-12-04 从每 10% 放宽：实测 10% 太密，反而整段被略过）。
  // 摘要多带一项「用词别书面」——2026-12-03 说过「这是推的」这种书面词，三条症状里没有它。
  ...[20, 40, 60].map((p) => ({
    key: `skill${p}`,
    percent: p,
    text: `上下文 ${p}%：又滑了一段，翻一眼说话那份——对称句、应声开头、判断多事实少、用词别书面，哪条在犯就改哪条。`,
  })),
]);

/** token 数按 K 显示，去掉无意义的 .0 尾巴；不足 1K 就报原数。 */
function fmtTokens(value) {
  if (value < 1000) return String(Math.round(value));
  const inK = value / 1000;
  return inK >= 100 ? `${Math.round(inK)}K` : `${inK.toFixed(1).replace(/\.0$/, '')}K`;
}

/** 小时数转定时器毫秒；normalize 后已经保证落在 1–168，这里再兜一道。 */
function intervalMsOf(hours) {
  const value = Number(hours);
  return (Number.isFinite(value) && value > 0 ? value : 1) * 3600 * 1000;
}

/** 两段式本地时间：['2026-11-18', '08:50']；格式化器不可用时为 null。 */
function buildFormatter(timeZone) {
  const options = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  };
  try {
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone });
  } catch {
    // timeZone 无效时回落到进程所在时区，和以前的处理一致
    try {
      return new Intl.DateTimeFormat('en-US', options);
    } catch {
      return null;
    }
  }
}

/** 按 timeZone 取本地日期 `YYYY-MM-DD` 与周几（0=周日；-1=拿不到）。 */
function localDayInfo(nowMs, timeZone) {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
    });
    const parts = fmt.formatToParts(new Date(nowMs));
    const get = (type) => parts.find((part) => part.type === type)?.value ?? '';
    const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
      key: `${get('year')}-${get('month')}-${get('day')}`,
      weekday: weekdayMap[get('weekday')] ?? -1,
    };
  } catch {
    const d = new Date(nowMs);
    return {
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      weekday: d.getDay(),
    };
  }
}

/** 启动与注入的自检日志：写在 clock 同目录的 aux-debug.log，超过 200KB 就不再写。 */
function makeDiag(file) {
  const LIMIT = 200 * 1024;
  return (msg) => {
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      // 到上限就轮转，**不停写**（2026-12-05 修：原来是到顶直接 return，
      // 结果是诊断能力悄悄死掉——两天没有任何日志，谁也不知道）。
      let size = 0;
      try {
        size = statSync(file).size;
      } catch {
        size = 0;
      }
      if (size > LIMIT) {
        const backup = `${file}.1`;
        try {
          if (existsSync(backup)) unlinkSync(backup);
        } catch {
          /* 删不掉旧的就算了 */
        }
        try {
          renameSync(file, backup);
          appendFileSync(file, `${new Date().toISOString()} ---- rotated from ${backup} ----\n`, 'utf8');
        } catch {
          /* 轮转失败也不能挡住这次写入 */
        }
      }
      appendFileSync(file, `${new Date().toISOString()} ${msg}\n`, 'utf8');
    } catch {
      /* 诊断日志写不了不影响插件 */
    }
  };
}

/**
 * 换新提醒的状态：`%USERPROFILE%\.dsh\aux-state.json`。
 *
 * 这个文件只放状态、不放用户设置（设置永远在 aux-settings.json）。读不到、写不进
 * 都不许影响会话：读失败当「从没提醒过」，写失败吞掉，宿主另有内存兜底。
 */
/** 交接目录的锁存（单独一个小文件，别去动 aux-state.json 的既有结构）。 */
function makeLatchStore(file) {
  function read() {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return typeof parsed?.handoverDir === 'string' ? parsed.handoverDir : '';
    } catch {
      return '';
    }
  }
  function write(dir) {
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ handoverDir: dir }, null, 2)}\n`, 'utf8');
      return true;
    } catch {
      return false;
    }
  }
  return { read, write };
}

/** 从 agent 身上尽力拿工作区绝对路径；拿不到返回空串（调用方退回兜底目录）。 */
function resolveWorkspace(agent) {
  const picks = [
    agent?.session?.cwd,
    agent?.session?.header?.cwd,
    agent?.session?.header?.workspace,
    agent?.session?.header?.workspacePath,
    agent?.session?.meta?.cwd,
    agent?.cwd,
    agent?.workspace,
    agent?.config?.cwd,
  ];
  for (const v of picks) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return '';
}

function makeStateStore(file) {
  /** 返回 `{ lastRotateReminderAt, lastMemoryReminderDay }`，值要么是字符串要么是 null。 */
  function read() {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { lastRotateReminderAt: null, lastMemoryReminderDay: null };
      }
      const at = parsed.lastRotateReminderAt;
      const day = parsed.lastMemoryReminderDay;
      return {
        lastRotateReminderAt: typeof at === 'string' ? at : null,
        lastMemoryReminderDay: typeof day === 'string' ? day : null,
      };
    } catch {
      return { lastRotateReminderAt: null, lastMemoryReminderDay: null };
    }
  }

  /** 写回状态；成功返回 true，失败 false（不抛）。 */
  function write(state) {
    try {
      mkdirSync(dirname(file), { recursive: true });
      const body = {
        lastRotateReminderAt: state.lastRotateReminderAt ?? null,
        lastMemoryReminderDay: state.lastMemoryReminderDay ?? null,
      };
      writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  return { read, write };
}

export function apply(ctx, config) {
  // 诊断日志固定写在用户数据目录，跟 clock.md 放一起：不依赖 patch config
  // （2026-11-29 修：2.8.0 把 patch 里的 clockFile 删了，config.clockFile 变成空，
  //  旧写法 diag('') 之后一条日志都不写，排查时等于没有日志）。
  const diag = makeDiag(join(homedir(), '.dsh', 'aux', 'aux-debug.log'));
  diag(`apply start clockFile=${config?.clockFile ?? '(none)'}`);
  /** patch 里的 config 规整后作为出厂默认；设置文件被删掉时回到这一份。 */
  const patchDefaults = normalizeSettings(config, DEFAULT_SETTINGS);
  /** 用户设置文件：设置页保存到这里，启动和每次热更新都读它。 */
  const settingsFile = join(homedir(), '.dsh', 'aux-settings.json');
  /** 换新提醒的状态文件：只存 lastRotateReminderAt。 */
  const stateStore = makeStateStore(join(homedir(), '.dsh', 'aux-state.json'));
  /** 记录「本会话的交接段最后一次被检测到已填」的时间戳；用来做 6 小时宽限。 */
  const filledStore = (() => {
    const file = join(homedir(), '.dsh', 'aux', 'handover-filled.json');
    function readAll() {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }
    return {
      get(sessionId) {
        const all = readAll();
        const v = all[sessionId];
        return Number.isFinite(v) ? v : 0;
      },
      set(sessionId, at) {
        try {
          const all = readAll();
          all[sessionId] = at;
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`, 'utf8');
        } catch {
          /* 记不上就退回"没有记录"，最多多催一次 */
        }
      },
    };
  })();

/** 交接目录锁存：第一次拿到工作区时定下来，之后一直用它（设置里填了就以设置为准）。 */
  const latchStore = makeLatchStore(join(homedir(), '.dsh', 'aux', 'handover-dir.json'));

  /** 文件指纹：有文件用 mtimeMs，没有就记 'missing'。 */
  function readStamp() {
    try {
      return String(statSync(settingsFile).mtimeMs);
    } catch {
      return 'missing';
    }
  }

  /** 当前生效的设置。启动时先读文件，读不到就用 patch 默认。 */
  let current = readSettings(settingsFile, patchDefaults) ?? patchDefaults;
  let stamp = readStamp();

  /** 定时器句柄与当前间隔；间隔改了要重建定时器，保存后下一拍就按新频率走。 */
  let clockTimer = null;
  let clockIntervalMs = intervalMsOf(current.clockIntervalHours);

  /** 最近一次读到的水位，供时钟行使用；没读到就写纯时间。 */
  let lastPercent = null;
  /**
   * 每个会话已经提醒过的档位（handover / compactSoon / nearlyFull / ledger），避免同一档反复说。
   * 关掉的档不往这里记账，所以重新打开后还能补发一次。
   */
  const notified = new Map();

  /**
   * 本进程内上次发换新提醒的时间（毫秒）。状态文件写不进去时靠它兜底，
   * 免得每个 pre-step 都重复提醒一次。0 = 本进程还没提醒过。
   */
  let lastRotateReminderMs = 0;

  /**
   * 周日整理提醒：上次提醒的本地日期（YYYY-MM-DD）。状态文件优先，内存兜底；
   * 同一个周日只注入一次，重启后不会重复。
   */
  let lastMemoryReminderDay = stateStore.read().lastMemoryReminderDay;

  /** /api/aux 路由是否已挂上。webServer 是可选服务，启动时拿不到就在第一次 pre-step 再试一次。 */
  let routesMounted = false;
  /** 懒挂载是否已经试过：只补试一次，还拿不到就不再试。 */
  let routesLazyTried = false;

  /** 时间格式化器按 timeZone 缓存；时区改了才重建。 */
  let formatter = null;
  let formatterZone = null;

  function localParts(timeZone) {
    if (formatterZone !== timeZone) {
      formatterZone = timeZone;
      formatter = buildFormatter(timeZone);
    }
    if (formatter === null) return null;
    const parts = formatter.formatToParts(new Date());
    const at = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return [`${at.year}-${at.month}-${at.day}`, `${at.hour}:${at.minute}`];
  }

  /** 间隔变了就重建定时器；还没建（启动阶段）就只记下新间隔。 */
  function syncClockTimer() {
    const nextMs = intervalMsOf(current.clockIntervalHours);
    if (nextMs === clockIntervalMs) return;
    clockIntervalMs = nextMs;
    if (clockTimer === null) return;
    clearInterval(clockTimer);
    clockTimer = setInterval(clockTick, clockIntervalMs);
    clockTimer.unref?.();
  }

  /**
   * 每次用配置前调一次：mtime 变了就重读。
   * 文件被删（设置页「恢复默认」）= 回到 patch 默认；文件刚好写坏时保留上一份好配置。
   */
  function refreshSettings() {
    const nextStamp = readStamp();
    if (nextStamp === stamp) return current;
    stamp = nextStamp;
    if (nextStamp === 'missing') {
      current = patchDefaults;
    } else {
      const loaded = readSettings(settingsFile, patchDefaults);
      if (loaded !== null) current = loaded;
    }
    syncClockTimer();
    return current;
  }

  /**
   * 读一次水位。pressureTokens 或 contextWindow 缺失、窗口不为正、读抛错，
   * 一律返回 null —— 读不到水位绝不影响会话本身。
   */
  function readWatermark(session) {
    try {
      const pressure = ctx.tokenMeter?.contextPressure?.(session);
      if (pressure === null || typeof pressure !== 'object') return null;
      const used = pressure.pressureTokens;
      const window = pressure.contextWindow;
      if (typeof used !== 'number' || typeof window !== 'number') return null;
      if (window <= 0 || used < 0) return null;
      return { used, window, percent: Math.round((used / window) * 100) };
    } catch {
      return null;
    }
  }

  /**
   * 上次提醒的时间（毫秒），状态文件优先，其次本进程内存里的。
   * 0 = 还没有任何记录（= 从未提醒过）。
   *
   * 内存那份是写状态失败时的兜底：免得状态写不进去，每个 pre-step 都重复提醒一次。
   */
  function lastRotateMs() {
    const state = stateStore.read();
    const fromFile =
      state.lastRotateReminderAt === null ? 0 : Date.parse(state.lastRotateReminderAt);
    return Math.max(Number.isFinite(fromFile) ? fromFile : 0, lastRotateReminderMs);
  }

  /**
   * 追加一行时钟；写失败（目录、权限、格式化器缺失）静默跳过。
   * 常规行只按 clockIntervalHours 写，换新提醒的标记行由 appendRotateMarkerLine 单独写。
   */
  function clockTick() {
    const settings = refreshSettings();
    const clockFile = settings.clockFile;
    if (!clockFile) return;
    const parts = localParts(settings.timeZone);
    if (parts === null) return;
    const suffix = lastPercent === null ? '' : ` 上下文 ${lastPercent}%`;
    try {
      mkdirSync(dirname(clockFile), { recursive: true });
      appendFileSync(clockFile, `${parts[0]} ${parts[1]}${suffix}\n`, 'utf8');
    } catch {
      // 时钟写失败不影响会话
    }
  }

  /**
   * 换新提醒到点时额外写的一行：`YYYY-MM-DD HH:mm · 该换会话`，能读到水位时再带
   * ` 上下文 NN%`（例：`2026-11-18 20:50 · 该换会话 上下文 66%`）。
   *
   * 跟常规时钟行是两回事：各自追加、互不覆盖；同一时刻碰巧两行都有也照样并排，不做去重。
   * 写失败吞掉，不影响注入。
   */
  function appendRotateMarkerLine(settings, percent) {
    const clockFile = settings.clockFile;
    if (!clockFile) return;
    const parts = localParts(settings.timeZone);
    if (parts === null) return;
    const suffix = percent === null ? '' : ` 上下文 ${percent}%`;
    try {
      mkdirSync(dirname(clockFile), { recursive: true });
      appendFileSync(clockFile, `${parts[0]} ${parts[1]} · 该换会话${suffix}\n`, 'utf8');
    } catch {
      // 这一行写不进去也不影响注入
    }
  }

  /**
   * 交接目录；定不出来就是空串。目录与时钟文件**解耦**（2026-11-29）：
   * `settings.handoverDir` 填了就用它；留空则用第一次能拿到工作区时锁存下来的目录
   * （`<工作区>/report-cache`）；再不行退 `~/.dsh/aux`。
   */
  function handoverDirOf(settings, agent) {
    const latched = latchStore.read();
    const { dir, latch } = resolveHandoverDir({
      handoverDir: settings.handoverDir,
      latched,
      workspace: resolveWorkspace(agent),
      fallback: join(homedir(), '.dsh', 'aux'),
    });
    if (latch !== '' && latch !== latched) {
      latchStore.write(latch);
      diag(`handover dir latched=${latch}`);
    }
    return dir;
  }

  /** 交接文件路径（一天一份）；定不出目录就返回 null。 */
  function handoverFilePath(settings, sessionId, now, agent) {
    const dir = handoverDirOf(settings, agent);
    if (dir === '') return null;
    return resolve(dir, dayFileName(now));
  }

  /**
   * 交接文件的互斥锁（best-effort）：`<file>.lock` 用 'wx' 独占创建，拿不到就短暂重试。
   * 拿锁失败也照写——宁可多一段，不要因为锁不到而什么都不写。
   * 交接是低频动作（一天几次），这里用忙等几十毫秒，比引依赖省事。
   */
  function withHandoverLock(file, fn) {
    const lockPath = `${file}.lock`;
    const deadline = Date.now() + 2000;
    let fd = null;
    for (;;) {
      try {
        fd = openSync(lockPath, 'wx');
        break;
      } catch (err) {
        if (err?.code !== 'EEXIST' || Date.now() > deadline) break;
        const until = Date.now() + 40;
        while (Date.now() < until) {
          /* 等另一个会话把这一小段写完 */
        }
      }
    }
    try {
      return fn();
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* 忽略 */ }
        try { unlinkSync(lockPath); } catch { /* 忽略 */ }
      }
    }
  }

  /**
   * 当天那份交接里，占位符还在不在——还在就说明还没填内容（2026-12-04 加）。
   *
   * 用途：50% 之后每轮催一次「现在写交接」，直到占位符消失。
   * 原来那档提醒每会话只说一次，赶上我在回别人的话就再也不会出现。
   */
  /** 本会话的交接段填了没有；"已填"时顺手记一次时间戳。 */
  function handoverFilledNow(settings, agent, sessionId) {
    const dir = handoverDirOf(settings, agent);
    if (dir === '') return false;
    const file = resolve(dir, dayFileName(new Date()));
    try {
      if (!existsSync(file)) return false;
      const section = sessionSectionText(readFileSync(file, 'utf8'), sessionId);
      if (section === null) return false;
      return !(
        section.includes('（3–5 条，一句话一条）')
        || section.includes('（这一档的进展、新结论、状态变化，补在这里）')
      );
    } catch {
      return false;
    }
  }

  /**
   * 这一轮要不要催写交接。
   *
   * 2026-12-04 修：原来只要"当天那份没有本会话的段"就催——可会话是跨天的，
   * 昨晚刚写完、今天刚过午夜就被当成"几天没交接"。
   * 现在加 6 小时宽限：距上次"检测到本会话段已填"超过 6 小时才催（无记录按超过）。
   */
  function handoverNeedsWork(settings, agent, sessionId) {
    if (handoverFilledNow(settings, agent, sessionId)) {
      filledStore.set(sessionId, Date.now());
      return false;
    }
    const last = filledStore.get(sessionId);
    return last === 0 || Date.now() - last > 6 * 3600 * 1000;
  }

  /**
   * 写盘前把当天那份备份一份（2026-12-04 加）。
   *
   * 为什么：多会话共用一份交接，万一有人整份重写，别的会话的段就没了——
   * 那天凌晨我的段就是这么丢的，而且没有备份可救。这里每次写前存一份带时间戳的副本，
   * 只留最近 3 份，够救人也不占地方。**任何异常都吞掉**：备份失败不影响主流程。
   */
  function backupHandover(file) {
    try {
      if (!existsSync(file)) return;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      copyFileSync(file, `${file}.bak-${stamp}`);
      // 只留最近 3 份
      const dir = dirname(file);
      const base = `${file.split(/[\\/]/).pop()}.bak-`;
      const olds = readdirSync(dir)
        .filter((name) => name.startsWith(base))
        .sort()
        .reverse();
      for (const name of olds.slice(3)) {
        try { unlinkSync(resolve(dir, name)); } catch { /* 清不掉就算了 */ }
      }
    } catch {
      /* 备份失败不影响写盘 */
    }
  }

  /** 每次写完都把当天那份同步成「交接-最新.md」，接手时读固定名即可。 */
  function mirrorLatest(file) {
    try {
      copyFileSync(file, join(dirname(file), LATEST_COPY_NAME));
    } catch (err) {
      diag(`handover mirror failed ${String(err?.message ?? err)}`);
    }
  }

  /**
   * 更新块标题里的时刻 `HH:mm`：优先按配置的 timeZone（跟时钟行同一口径），
   * 格式化器不可用时退回进程本地时间。
   */
  function clockTimeText(settings) {
    const parts = localParts(settings.timeZone);
    if (parts !== null) return parts[1];
    const now = new Date();
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }

  /**
   * 把某一档的交接动作落到磁盘上，返回要追加进注入的那一行指针；写不出来返回 null。
   *
   * 2026-11-29 起**一天一份**（`交接-<日期>.md`），多个会话往同一份里加自己的段。
   *
   * **只用 append，永不整份重写**（2026-11-29 修并发）：原来"新会话第一次写"是
   * 读文件 → 拼 body → 整份覆盖写；两个会话同时走到这一步时，后写的会把先写的那段
   * 覆盖掉（read-modify-write 竞争），症状是「少一段」且没有任何报错。
   * 现在：
   * - 文件不存在：`wx` 独占创建并写文件头，谁先建谁写，另一个拿到 EEXIST 直接跳过；
   * - 段在不在：读一次只当参考，**不作覆盖依据**；
   * - 写段 / 写更新块一律 `appendFileSync`；
   * - 外面再套一把 `<file>.lock` 互斥，减少同毫秒重复追加。
   * 最坏结果是多一段（可读、可人工合并），不会静默丢段。
   * 每次写完都把当天这份覆盖成 `交接-最新.md`；异常一律吞掉，只写诊断日志。
   */
  function writeHandoverForTier(settings, sessionId, reminder, agent) {
    const now = new Date();
    const dir = handoverDirOf(settings, agent);
    if (dir === '') return null;
    const file = resolve(dir, dayFileName(now));
    try {
      mkdirSync(dir, { recursive: true });
      const timeText = clockTimeText(settings);
      return withHandoverLock(file, () => {
        // ① 写之前先备份（整份覆盖也救得回来）；备份失败不影响主流程
        backupHandover(file);
        // ② 文件不存在就独占创建（并发时只有一个能建成，另一个 EEXIST 跳过）
        try {
          const fd = openSync(file, 'wx');
          try {
            writeFileSync(fd, renderFileHeader(now), 'utf8');
          } finally {
            closeSync(fd);
          }
          diag(`handover file created=${file}`);
        } catch (err) {
          if (err?.code !== 'EEXIST') throw err;
        }
        // ② 本会话的段在不在（只作参考）
        const existing = readFileSync(file, 'utf8');
        const hasSession = existing.includes(sessionMarker(sessionId));
        if (!hasSession) {
          appendFileSync(file, renderSessionSection(now, sessionId, timeText), 'utf8');
          mirrorLatest(file);
          diag(`handover section appended=${file}`);
          return `模板已生成：${file}`;
        }
        if (reminder.writeMode === 'create') {
          diag(`handover section exists=${file}`);
          return `交接已存在：${file}`;
        }
        appendFileSync(file, renderUpdateBlock(settings[reminder.percentKey], timeText, sessionId), 'utf8');
        mirrorLatest(file);
        diag(`handover updated percent=${settings[reminder.percentKey]} file=${file}`);
        return `交接已更新：${file}`;
      });
    } catch (err) {
      diag(`handover write failed file=${file} ${String(err?.message ?? err)}`);
      return null;
    }
  }

  ctx.effect(() => {
    // 进程起来先补一行：上次关机期间的空白在这里收口
    clockTick();
    clockIntervalMs = intervalMsOf(current.clockIntervalHours);
    clockTimer = setInterval(clockTick, clockIntervalMs);
    // 别让这个定时器单独吊住宿主进程
    clockTimer.unref?.();
    return () => {
      if (clockTimer !== null) {
        clearInterval(clockTimer);
        clockTimer = null;
      }
    };
  }, 'aux: 时钟定时器');

  ctx.on(
    'agent/pre-step',
    async ({ agent, step, signal }, next) => {
      const decision = await next();
      if (decision.kind === 'reject' || signal.aborted) return decision;

      // webServer 可能晚于本插件就绪：借第一次 pre-step 补挂一次路由（只试一次）
      if (!routesMounted && !routesLazyTried) {
        routesLazyTried = true;
        mountRoutes();
      }

      // 每次用配置前都热更新一次：设置页保存后，下一轮立刻按新值注入
      const settings = refreshSettings();

      // 范围检查排在最前面：先算范围，再决定要不要做任何事。
      // 它必须排在读数门限、已提醒档位、换新提醒状态之前——否则范围外的会话会把状态推着走；
      // 不在范围里就一条都不注入（连读数也不发）。时钟行不经过这里，按间隔照常写。
      const sessionId = String(agent.session?.header?.id ?? agent.id ?? 'unknown');
      if (!inScope(settings.scopeSessions, sessionId)) {
        diag(`skip scope session=${sessionId}`);
        return decision;
      }

      const watermark = readWatermark(agent.session);
      if (watermark === null) return decision;
      lastPercent = watermark.percent;

      let seen = notified.get(sessionId);
      if (seen === undefined) {
        seen = new Set();
        notified.set(sessionId, seen);
      }

      const texts = [];
      // 每轮第一步报一次读数（设置页可以关掉；关掉只影响读数，不影响下面的提醒）
      if (settings.injectPerTurn && step === 1) {
        texts.push(
          `上下文水位：${watermark.percent}%（已用 ${fmtTokens(watermark.used)} / 窗口 ${fmtTokens(watermark.window)}）`,
        );
      }
      // 跨过新的一档时不管第几步都额外说一次，每档每会话只说一次。
      // 每一档先看自己的百分比：为 0 就表示这一档关闭，整档跳过、连「已提醒」都不记——
      // 不占掉它的一次性名额，中途把它改回大于 0 还能补上。
      // 「写交接」勾只决定要不要写/更新交接文件，**不决定提醒发不发**：
      // 勾着才写盘，并在文案里追加一行「已生成 / 已更新」；不勾就只发提醒，文案里不出现那行。
      // 三档写的是同一份文件：交接档首次写、折叠 / 用完档追加更新块（见 writeHandoverForTier）。
      for (const reminder of REMINDERS) {
        const threshold = settings[reminder.percentKey];
        // 0 = 关闭这一档（normalizeSettings 已保证是 0–100 的整数）
        if (!(threshold > 0)) continue;
        if (watermark.percent < threshold || seen.has(reminder.key)) continue;
        seen.add(reminder.key);
        let text = reminder.text(watermark.percent);
        if (settings[reminder.handoverKey] === true) {
          // 写失败就只是少了这一行：提醒照发，不假装文件已经在了
          const handoverLine = writeHandoverForTier(settings, sessionId, reminder, agent);
          if (handoverLine !== null) text += `\n${handoverLine}`;
        }
        texts.push(text);
      }
      // 写长期记忆是**独立一档**，不挂在交接档上：用自己的水位、自己的名额，
      // 只注入那一句、不落任何文件；与交接/折叠/用完三档互不影响，位置可以各不相同。
      // 填 0 = 关闭这一档，同样不记名额（之后改回大于 0 且水位已在线会补发一次）。
      if (
        settings.ledgerPercent > 0 &&
        watermark.percent >= settings.ledgerPercent &&
        !seen.has('ledger')
      ) {
        seen.add('ledger');
        // 其它三档都带水位前缀，这一句也带上，免得看不出是哪条触发线
        texts.push(`上下文 ${watermark.percent}%：${LEDGER_REMINDER_TEXT}`);
      }
      // 翻技能提醒：跟上面的水位档一样，跨过就说一次，每档每会话只占一个名额。
      // 文案里的数字是当下水位，不是档位线——到 55% 时才第一次扫到 20% 那档也能看出来。
      for (const skillReminder of SKILL_REMINDERS) {
        if (watermark.percent >= skillReminder.percent && !seen.has(skillReminder.key)) {
          seen.add(skillReminder.key);
          texts.push(`上下文 ${watermark.percent}%：${skillReminder.text}`);
        }
      }
      // 换新提醒：每次 pre-step 都查（不限第几步）。周期三选一（interval / weekly / monthly），
      // 「周几 / 几号」按 timeZone 算本地日期；从未提醒过就立刻提醒。
      // 到点就注入一次并落状态；关机期间错过的那次，下次打开的第一轮补上，而且只补一次。
      // 会话范围已在上面的全局 scopeSessions 检查里处理，走到这里就一定在范围内。
      const lastMs = lastRotateMs();
      if (isRotateDue(Date.now(), lastMs === 0 ? null : lastMs, settings, settings.timeZone)) {
        lastRotateReminderMs = Date.now();
        texts.push(
          `本周换会话提醒：这一场已经用了 ${watermark.percent}%（窗口 ${fmtTokens(watermark.window)}）。` +
            '要换就说一声，我按 `tools/rotate-qq-session.mjs` 走——先写交接，再改绑定，最后重启。',
        );
        // 顺带在时钟文件里留一行标记；写失败只吞掉，不影响上面的注入
        appendRotateMarkerLine(settings, watermark.percent);
        // 写失败不重试到爆：内存里的时间已经挡住本进程的重复提醒，重启后再说
        stateStore.write({
          ...stateStore.read(),
          lastRotateReminderAt: new Date(lastRotateReminderMs).toISOString(),
        });
      }
      // 记忆库整理提醒：按 settings.memoryReminderWeekday 判断（-1 = 关闭；0=周日 … 6=周六），
      // 同一个日子只注入一次（状态文件 + 内存双保险）。关机错过不补——它是提醒，不是任务。
      const memoryWeekday = settings.memoryReminderWeekday;
      if (memoryWeekday >= 0) {
        const today = localDayInfo(Date.now(), settings.timeZone);
        if (today.weekday === memoryWeekday && lastMemoryReminderDay !== today.key) {
          lastMemoryReminderDay = today.key;
          texts.push(
            '记忆库整理提醒：今天到了整理日——读 `mnemon-curation` 技能，按「诊断 → 盘点 → 三档」扫一眼；' +
              '该合并的、该删的、该降级的先列单给他圈，别直接动。',
          );
          stateStore.write({ ...stateStore.read(), lastMemoryReminderDay: lastMemoryReminderDay });
        }
      }
      // 50% 之后交接还没填：每轮催一次，直到占位符消失（2026-12-04）。
      // 不做 seen 门：这条的用处就是"反复出现"，只说一次等于没说。
      // 必须放在「texts 为空就 return」之前，否则没有其它注入的那一轮它根本执行不到。
      if (
        settings.handoverPercent > 0 &&
        watermark.percent >= settings.handoverPercent &&
        handoverNeedsWork(settings, agent, sessionId)
      ) {
        texts.push('交接还没写：现在写（当天那份，把结论落进长期记忆和技能索引），写完再回别人的话。');
      }

      if (texts.length === 0) return decision;
      // 带上会话 id：日志里没有它就没法判断某条注入属于哪个会话（范围限定时尤其重要）
      diag(`inject session=${sessionId} step=${step} texts=${JSON.stringify(texts)}`);

      return {
        ...decision,
        messages: [
          ...decision.messages,
          ...texts.map((text) => ({
            // data.id 必须写：宿主校验要求每条 user/message 都能对上一个带 id 的消息，
            // 缺了它会在会话重新加载时报 "lacks an identified message" 并判定 corrupt。
            // 2026-11-18 事故：手写字面量替代 createUserMessage 时漏了这个字段，
            // 攒了 31 条之后会话加载失败。别再省。
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text }],
            source: {
              kind: name,
              form: 'snapshot',
              sections: [{ name, text }],
            },
          })),
        ],
      };
    },
    { prepend: true },
  );

  /* ─────────────── HTTP（设置页用） ─────────────── */

  const sendJson = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };

  const readBody = (req) =>
    new Promise((resolve) => {
      let data = '';
      let done = false;
      // 超过 1MB 得先把 Promise 收掉再掐断：只 destroy 的话它永远不 settle
      const finish = (value) => {
        if (!done) {
          done = true;
          resolve(value);
        }
      };
      req.on('data', (chunk) => {
        data += chunk;
        if (data.length > 1_000_000) {
          data = '';
          finish({});
          req.destroy();
        }
      });
      req.on('end', () => {
        try {
          finish(JSON.parse(data || '{}'));
        } catch {
          finish({});
        }
      });
      req.on('error', () => finish({}));
    });

  /** 来源校验：浏览器带了 Origin 就必须等于 `http://` + Host，别的网页挡在外面。 */
  const originAllowed = (req) => {
    const origin = req.headers.origin;
    if (!origin) return true;
    return origin === `http://${req.headers.host || ''}`;
  };

  const handle = async (req, res, url) => {
    const path = url.pathname;

    if (req.method === 'GET' && path === '/api/aux/settings') {
      refreshSettings();
      return sendJson(res, 200, {
        ok: true,
        // settings 是文件里的原样（没文件就是 null）；effective 是此刻真正生效的那一份
        settings: readSettings(settingsFile, patchDefaults),
        effective: current,
      });
    }

    if (req.method === 'POST' && path === '/api/aux/settings') {
      const base = refreshSettings();
      const body = await readBody(req);
      const next = normalizeSettings(body, base);
      try {
        writeSettings(settingsFile, next);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
      }
      // 写成功后立刻切到新值，不等下一轮 mtime 检查
      current = next;
      stamp = readStamp();
      syncClockTimer();
      return sendJson(res, 200, { ok: true, settings: current });
    }

    if (req.method === 'POST' && path === '/api/aux/reset') {
      try {
        unlinkSync(settingsFile);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      // 文件没了 ⇒ 回到 patch 里的 config
      current = patchDefaults;
      stamp = 'missing';
      syncClockTimer();
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { ok: false, error: `未知接口：${req.method} ${path}` });
  };

  /* ─────────────── 路由挂载：webServer 可选，懒挂载 ─────────────── */

  /**
   * 探测 webServer 并注册 `/api/aux` 路由；成功返回 true。
   *
   * 启动时试一次；拿不到不算失败——有的 profile 根本没有 webServer，有的则是
   * webServer 服务晚于本插件才就绪。后者由第一次 pre-step 再补试一次。
   * 注册仍走 ctx.effect，插件卸载时路由会跟着撤掉。
   */
  function mountRoutes() {
    if (routesMounted) return true;

    // 服务未注入时直接读 ctx.webServer 可能抛错，所以用 ctx.get 探测
    let webServer;
    try {
      webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined;
    } catch {
      webServer = undefined;
    }
    if (!webServer || typeof webServer.register !== 'function') return false;

    try {
      ctx.effect(
        () =>
          webServer.register({
            kind: 'prefix',
            path: '/api/aux',
            handler: async (req, res) => {
              if (!originAllowed(req)) {
                try {
                  sendJson(res, 403, { ok: false, error: '只接受同源请求' });
                } catch {
                  // 响应已经发不出去就算了
                }
                return;
              }
              try {
                await handle(req, res, new URL(req.url, 'http://127.0.0.1'));
              } catch (err) {
                try {
                  sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
                } catch {
                  // 响应已经发不出去就算了
                }
              }
            },
          }),
        'aux: /api/aux 路由',
      );
    } catch (err) {
      // 路由挂不上只影响设置页读写，水位与时钟照常
      console.warn(`[aux] /api/aux 路由没挂上：${String(err?.message ?? err)}`);
      return false;
    }

    routesMounted = true;
    return true;
  }

  if (!mountRoutes()) {
    console.warn('[aux] 暂时没有 webServer 服务：/api/aux 路由先不挂，第一次 pre-step 时再试一次；水位与时钟照常。');
  }
}

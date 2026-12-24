'use strict';
// Agent 看到的时间（{{Date}}、{{Time}}、{{Today}}）由 messageProcessor 按 REPORT_TIMEZONE 生成，
// 未配置时依次回退到 DEFAULT_TIMEZONE、Asia/Shanghai。Agent 按看到的时间填写 timely_contact，
// 解析时必须使用同一时区，不能使用服务器本机时区。

const FALLBACK = 'Asia/Shanghai';
const formatters = new Map();

function reportTimezone(env = process.env) {
    return env.REPORT_TIMEZONE || env.DEFAULT_TIMEZONE || FALLBACK;
}

function formatterFor(timeZone) {
    if (!formatters.has(timeZone)) {
        const options = { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
            second: 'numeric', hourCycle: 'h23' };
        let formatter;
        try { formatter = new Intl.DateTimeFormat('en-US', { ...options, timeZone }); } catch (error) {
            console.warn(`[AgentClock] 时区“${timeZone}”无效，按 ${FALLBACK}：${error.message}`);
            formatter = new Intl.DateTimeFormat('en-US', { ...options, timeZone: FALLBACK });
        }
        formatters.set(timeZone, formatter);
    }
    return formatters.get(timeZone);
}

// 某个时刻在该时区的墙上时间。
function wallClockOf(date, timeZone = reportTimezone()) {
    const parts = Object.fromEntries(formatterFor(timeZone).formatToParts(date)
        .filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
    return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
}

// 该时区的墙上时间换成时刻。日期不存在（2 月 30 日、25 点）或落在夏令时跳过的那一小时，返回 null。
function wallClockToDate({ year, month, day, hour, minute, second = 0 }, timeZone = reportTimezone()) {
    const target = Date.UTC(year, month - 1, day, hour, minute, second);
    const normalized = new Date(target);
    if (normalized.getUTCFullYear() !== year || normalized.getUTCMonth() !== month - 1 || normalized.getUTCDate() !== day
        || normalized.getUTCHours() !== hour || normalized.getUTCMinutes() !== minute || normalized.getUTCSeconds() !== second) {
        return null;
    }
    let instant = target;
    for (let i = 0; i < 3; i += 1) {
        const seen = wallClockOf(new Date(instant), timeZone);
        const seenAsUtc = Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute, seen.second);
        if (seenAsUtc === target) return new Date(instant);
        instant += target - seenAsUtc;
    }
    return null;
}

// 用于报错，便于 Agent 据此改正，例如“现在是 2026-11-14 18:08（Asia/Shanghai）”。
function nowText(timeZone = reportTimezone()) {
    const t = wallClockOf(new Date(Date.now()), timeZone);
    const pad = value => String(value).padStart(2, '0');
    return `现在是 ${t.year}-${pad(t.month)}-${pad(t.day)} ${pad(t.hour)}:${pad(t.minute)}（${timeZone}）`;
}

module.exports = { reportTimezone, wallClockOf, wallClockToDate, nowText };

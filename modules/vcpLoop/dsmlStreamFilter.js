'use strict';

/**
 * modules/vcpLoop/dsmlStreamFilter.js
 *
 * 流式响应的 DSML 拦截器。
 *
 * dsmlCallAdapter 处理的是「一整轮已经收完的正文」，对流式界面无效：
 * 上游写 <｜DSML｜ 的那一刻，那些字节已经通过 res.write 推给客户端并渲染出来了。
 * 本模块在 delta 转发之前把 DSML 块扣住，闭合后再按规则放行或丢弃。
 *
 * 难点是分片：一个标记可能被拆成 <｜DS / ML｜ calls> 两次到达，
 * 因此不能对单个 chunk 判定，必须维护暂存区。
 *
 * 判定规则（与 adapt 保持一致）：
 *   - 本轮已有标准工具块 → 整块丢弃（重复补写，界面不该看到）
 *   - 本轮没有标准块    → 转成标准块放行（前端已有渲染逻辑能识别）
 *
 * 误伤控制：只有 '<' 后面紧跟 ｜ 或 | 才进入候选，
 * 普通 '<'（HTML 标签、比较符号、数学公式）一律立即放行。
 */

const CLOSE_RE = /<\/\s*[｜|]\s*DSML\s*[｜|]\s*(?:tool_)?calls\s*>/i;
// 已经可以确认是 DSML 块开头的判定
const CONFIRMED_RE = /^<\s*[｜|]\s*DSML/i;
// 明确不是 DSML 的判定：'<' 后面跟了既不是竖线也不是空白的字符
const NOT_DSML_RE = /^<(?![｜|\s])/;
// '<' 后跟空白时，最多等这么多字符来确认是不是 < ｜ DSML
const MAX_MARKER_PROBE = 16;

/**
 * 原生 <tool_call> 块的开标与闭标。
 *
 * 与 DSML 一样属于「上游把工具调用写进正文」的形态，区别只是标记不同：
 * DSML 是 <｜DSML｜ calls>，这里是被训练数据驯化出来的 OpenAI 风格标签。
 * 不扣住的话，用户在流式界面上会先看到一整段裸标签，然后才被解析层转换。
 */
const TC_OPEN_TXT = '<tool_call>';
const TC_CLOSE_TXT = '</tool_call>';

/**
 * 探测 buffer 开头的 <tool_call> / </tool_call>。
 *
 * @returns {'open'|'close'|'wait'|null}
 *   open/close —— 已完整匹配到标记
 *   wait       —— 当前字符还是标记的前缀，需要等更多输入才能判定
 *   null       —— 确定不是 tool_call 标记，调用方按普通 '<' 处理
 *
 * 只认无空格的紧凑写法。带空格的变体（< tool_call >）在流式侧不拦，
 * 但仍会被 dsmlCallAdapter 在整轮收完后转换，不会丢失调用。
 */
function probeToolCall(buf) {
    const lower = buf.toLowerCase();
    if (lower.startsWith(TC_OPEN_TXT)) return 'open';
    if (lower.startsWith(TC_CLOSE_TXT)) return 'close';
    if (TC_OPEN_TXT.startsWith(lower)) return 'wait';
    if (TC_CLOSE_TXT.startsWith(lower)) return 'wait';
    return null;
}

class DsmlStreamFilter {
  constructor(options = {}) {
    this.buffer = '';
    this.inDsml = false;
    this.dsmlBuf = '';
    this.inToolCall = false;
    this.toolCallBuf = '';
    this.dropped = 0;
    this.converted = 0;
    this.enabled = options.enabled !== false;
    this._adapter = null;
  }

  _adapterRef() {
    if (!this._adapter) {
      // 延迟 require，避免模块循环依赖
      this._adapter = require('./dsmlCallAdapter');
    }
    return this._adapter;
  }

  /**
   * 处理一段增量文本。
   * @param {string} chunk 本次到达的正文增量
   * @param {boolean} hasStandardInRound 本轮是否已经出现过标准工具块
   * @returns {string} 可以放行给客户端的内容（可能为空字符串）
   */
  push(chunk, hasStandardInRound) {
    if (!this.enabled) return chunk;
    if (!chunk) return '';

    this.buffer += chunk;
    let out = '';
    let guard = 0;

    while (this.buffer.length > 0 && guard++ < 100000) {
      // ── <tool_call> 扣留状态 ──────────────────────────
      // 与 DSML 分支同构：闭合后才决定放行还是丢弃，
      // 区别是识别标记更简单（固定字符串，无 ｜ 变体）。
      if (this.inToolCall) {
        this.toolCallBuf += this.buffer;
        this.buffer = '';

        const ci = this.toolCallBuf.toLowerCase().indexOf(TC_CLOSE_TXT);
        if (ci === -1) break; // 还没闭合，等下一次

        const block = this.toolCallBuf.slice(0, ci + TC_CLOSE_TXT.length);
        this.buffer = this.toolCallBuf.slice(ci + TC_CLOSE_TXT.length);
        this.toolCallBuf = '';
        this.inToolCall = false;

        if (hasStandardInRound) {
          // 重复补写：丢弃，界面不该看到
          this.dropped += 1;
        } else {
          const adapted = this._adapterRef().adapt(block);
          out += adapted.text;
          this.converted += adapted.converted;
          if (adapted.converted === 0) this.dropped += 1;
        }
        continue;
      }

      if (this.inDsml) {
        // 已在 DSML 内：新到的内容先并入 dsmlBuf 再找闭合。
        // 闭合标签本身可能跨多次 push（</｜DSML｜ calls> 会被拆开），
        // 只对本次 buffer 匹配永远找不到它。
        this.dsmlBuf += this.buffer;
        this.buffer = '';

        const m = CLOSE_RE.exec(this.dsmlBuf);
        if (!m) break; // 还没闭合，等下一次

        const block = this.dsmlBuf.slice(0, m.index + m[0].length);
        this.buffer = this.dsmlBuf.slice(m.index + m[0].length);
        this.dsmlBuf = '';
        this.inDsml = false;

        if (hasStandardInRound) {
          // 重复补写：丢弃，界面不该看到
          this.dropped += 1;
        } else {
          // 唯一表达：转成标准块，前端能识别
          const adapted = this._adapterRef().adapt(block);
          out += adapted.text;
          this.converted += adapted.converted;
        }
        continue;
      }

      // 未进入 DSML：找下一个 '<'
      const lt = this.buffer.indexOf('<');
      if (lt === -1) {
        out += this.buffer;
        this.buffer = '';
        break;
      }
      if (lt > 0) {
        out += this.buffer.slice(0, lt);
        this.buffer = this.buffer.slice(lt);
      }

      // buffer 现在以 '<' 开头。
      // 只有单独一个 '<' 时必须等下一个字符，否则 NOT_DSML_RE 的否定前瞻
      // 会在字符串末尾直接成功，把 '<｜' 的 '<' 提前放行，DSML 就漏出去了。
      if (this.buffer.length === 1) break;

      // <tool_call> 的探测优先于 DSML 的 '<｜' 判定：
      // 两者都以 '<' 开头，但 tool_call 后面跟的是字母 t，
      // NOT_DSML_RE 会把 't' 当成「肯定不是 DSML」直接放行，必须先拦。
      const tcProbe = probeToolCall(this.buffer);
      if (tcProbe === 'wait') break; // 前缀未完整，等更多输入
      if (tcProbe === 'open') {
        this.inToolCall = true;
        this.toolCallBuf = this.buffer;
        this.buffer = '';
        // 同一 chunk 内已经闭合的情况
        const ci = this.toolCallBuf.toLowerCase().indexOf(TC_CLOSE_TXT);
        if (ci !== -1) {
          const block = this.toolCallBuf.slice(0, ci + TC_CLOSE_TXT.length);
          const rest = this.toolCallBuf.slice(ci + TC_CLOSE_TXT.length);
          this.toolCallBuf = '';
          this.inToolCall = false;
          this.buffer = rest;
          if (hasStandardInRound) {
            this.dropped += 1;
          } else {
            const adapted = this._adapterRef().adapt(block);
            out += adapted.text;
            this.converted += adapted.converted;
            if (adapted.converted === 0) this.dropped += 1;
          }
        }
        continue;
      }

      if (NOT_DSML_RE.test(this.buffer)) {
        out += '<';
        this.buffer = this.buffer.slice(1);
        continue;
      }

      if (CONFIRMED_RE.test(this.buffer)) {
        // 确认是 DSML 开头，转入扣留模式（这块内容不再进 out）
        this.inDsml = true;
        this.dsmlBuf = this.buffer;
        this.buffer = '';
        // 立刻找闭合，处理「同一 chunk 里已经完整」的情况
        const m = CLOSE_RE.exec(this.dsmlBuf);
        if (m) {
          const block = this.dsmlBuf.slice(0, m.index + m[0].length);
          const rest = this.dsmlBuf.slice(m.index + m[0].length);
          this.dsmlBuf = '';
          this.inDsml = false;
          this.buffer = rest + this.buffer;
          if (hasStandardInRound) {
            this.dropped += 1;
          } else {
            const adapted = this._adapterRef().adapt(block);
            out += adapted.text;
            this.converted += adapted.converted;
          }
        }
        continue;
      }

      // 还不能判定：'<' 后跟空白的话，可能要等更多字符才知道是不是 < ｜ DSML
      if (this.buffer.length < MAX_MARKER_PROBE) {
        break; // 继续等
      }
      // 等够了仍不匹配 → 不是 DSML，放行这个 '<'
      out += '<';
      this.buffer = this.buffer.slice(1);
    }

    return out;
  }

  /**
   * 流结束时收尾。
   *
   * 扣着的内容一律不外泄原始标记：目标是界面上不再出现 <｜DSML｜ 字样。
   *   - 未闭合但能解析出调用 → 转成标准块放行（模型本来就打算调工具）
   *   - 未闭合且解析不出    → 整段丢弃（宁可少显示，也不把半截协议漏给用户）
   *   - 还只是 '<｜DS' 这种前缀 → 同样丢弃
   */
  flush() {
    let out = '';

    // <tool_call> 未闭合收尾：与 DSML 同一策略——
    // 能解析出调用就转成标准块放行，解析不出就整段丢弃，
    // 绝不把半截协议标记漏给用户。
    if (this.inToolCall) {
      const block = this.toolCallBuf;
      this.toolCallBuf = '';
      this.inToolCall = false;
      const adapted = this._adapterRef().adapt(block);
      if (adapted && adapted.converted > 0) {
        out += adapted.text;
        this.converted += adapted.converted;
      } else {
        this.dropped += 1;
      }
    }

    if (this.inDsml) {
      const block = this.dsmlBuf;
      this.dsmlBuf = '';
      this.inDsml = false;
      const adapted = this._adapterRef().adapt(block);
      if (adapted && adapted.converted > 0) {
        out += adapted.text;
        this.converted += adapted.converted;
      } else {
        this.dropped += 1;
      }
    }
    // 剩下的 buffer 只可能是 '<' 开头的疑似协议前缀（DSML 或 tool_call），直接丢弃。
    if (this.buffer.startsWith('<')) {
      this.buffer = '';
    } else {
      out += this.buffer;
      this.buffer = '';
    }
    return out;
  }

  get stats() {
    return { dropped: this.dropped, converted: this.converted };
  }
}

module.exports = DsmlStreamFilter;
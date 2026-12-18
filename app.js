"use strict";

const $ = id => document.getElementById(id);
const number = n => Number(n).toLocaleString("en-US");
const percent = p => p === undefined ? "—" : (p * 100).toFixed(p < .0001 ? 5 : 3) + "%";
const binary = (n, p) => Math.trunc(n).toString(2).padStart(p, "0");
const decimal = n => String(Number(n.toPrecision(9)));
const rangeText = (a, b) => a === b ? `${decimal(a)} 附近的窄区间` :
  decimal(a) === decimal(b) ? `[${a}, ${b})` : `[${decimal(a)}, ${decimal(b)})`;
const candidateRange = (step, item) => step.unit ? rangeText(item.left, item.right) :
  `[${number(item.left)}, ${number(item.right)})`;
const printable = text => JSON.stringify(text);
const lengthFraming = "uint32be(bit_length) || payload_bits";
const state = {mode: "encode", ready: false, busy: false, running: false, steps: [], index: -1,
  follow: true, timer: null, controller: null, defaults: null, importedProtocol: null, importedPacket: null,
  protocol: null, source: null, result: null, pendingRender: false};

function showError(message) {
  $("error-banner").textContent = message;
  $("error-banner").hidden = !message;
}
function setRunState(text, kind = "") {
  $("run-state").textContent = text;
  $("run-state").className = "state-pill " + kind;
}
function updateButtons() {
  $("engine-switch").disabled = state.running;
  $("run-button").disabled = !state.ready || state.busy || state.running;
  $("stop-button").hidden = !state.running;
  $("encode-tab").disabled = state.running;
  $("decode-tab").disabled = state.running;
  $("reset-context").disabled = !state.defaults || state.running;
}
function readConfig() {
  return {context: $("context-input").value, precision: Number($("precision-input").value),
    temperature: Number($("temperature-input").value), topk: Number($("topk-input").value),
    max_tokens: Number($("max-tokens-input").value)};
}
function fillConfig(config) {
  $("context-input").value = config.context;
  $("precision-input").value = config.precision;
  $("temperature-input").value = config.temperature;
  $("topk-input").value = config.topk;
  $("max-tokens-input").value = config.max_tokens;
  updateSettings();
}
function updateSettings() {
  const config = readConfig();
  const legacy = state.mode === "decode" && state.importedProtocol &&
    !state.importedProtocol.canonical_layout?.startsWith("canonical-unit-");
  const digits = legacy ? `P = ${config.precision}` : `预览 ${config.precision} 位`;
  $("precision-label").textContent = legacy ? "每次查看的位数 P" : "二进制预览位数";
  $("settings-summary").textContent = `${digits} · τ = ${config.temperature}`;
  $("context-help").textContent = state.protocol && config.context !== state.protocol.context ?
    "上下文已修改，将在下次运行时使用。右侧已有步骤和结果仍对应修改前的上下文。" :
    "模型接着这段文字往下写。修改后在下次运行时使用；还原时须与生成时一致。";
  if (!state.steps.length) {
    $("context-preview").textContent = config.context;
    $("bit-position").textContent = digits;
  }
}
const hosted = !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
const api = hosted ? "http://127.0.0.1:8765" : "";
const formats = {bits: "原始比特", ascii: "7 位 ASCII", utf8: "UTF-8", utf16: "UTF-16LE"};
let demo = hosted, activeEncoding = "bits", pollTimer, statusVersion = 0;

function sourceBits(value, kind) {
  if (kind === "bits") {
    if (/[^01\s]/.test(value)) throw Error("比特串只能包含 0 和 1，可用空白分隔。");
    return {bits: value.replace(/\s/g, ""), code: "bits"};
  }
  if (/^[\x00-\x7f]*$/.test(value)) {
    return {bits: Array.from(value, ch => binary(ch.charCodeAt(0), 7)).join(""), code: "ascii"};
  }
  const bytes = new TextEncoder().encode(value);
  if (bytes.length <= value.length * 2) return {bits: Array.from(bytes, x => binary(x, 8)).join(""), code: "utf8"};
  let bits = "";
  for (let i = 0; i < value.length; i++) {
    const x = value.charCodeAt(i);
    bits += binary(x & 255, 8) + binary(x >>> 8, 8);
  }
  return {bits, code: "utf16"};
}
function decodeSource(bits, code) {
  if (code === "bits") return null;
  const width = code === "ascii" ? 7 : 8;
  if (!Object.hasOwn(formats, code) || bits.length % width || (code === "utf16" && bits.length % 16)) {
    throw Error("约定位数与源编码不符，请核对位数或选择原始比特。");
  }
  const bytes = [];
  for (let i = 0; i < bits.length; i += width) bytes.push(parseInt(bits.slice(i, i + width), 2));
  if (code === "ascii") return String.fromCharCode(...bytes);
  try {
    return new TextDecoder(formats[code], {fatal: true, ignoreBOM: true}).decode(new Uint8Array(bytes));
  } catch {
    throw Error("这些比特无法按所选源编码还原。请核对设置或改用原始比特。");
  }
}
function dropProtocol() {
  state.importedProtocol = null;
  state.importedPacket = null;
  $("raw-fields").hidden = false;
  $("import-status").textContent = "请保留续写开头的空格。长度和源编码须与生成时一致。";
}
function configureEngine(useDemo, status) {
  if (state.running) return;
  clearInterval(pollTimer);
  statusVersion++;
  demo = useDemo;
  dropProtocol();
  state.defaults = null;
  state.ready = state.busy = false;
  $("engine-switch").hidden = !hosted;
  $("engine-switch").textContent = demo ? "连接本机 Qwen" : "返回在线演示";
  $("mode-intro").textContent = demo ?
    "浏览器用固定的 8 个候选词元演示区间算法。无需模型，输入留在本页。连接本机 Qwen 可使用真实模型。" :
    "用本机模型生成文字。消息位数和源编码单独约定，最后一个合法后缀确定后即停止。";
  $("unit-probability-help").textContent = demo ?
    "演示词表按位置轮换，每步有 8 个候选。权重依次是 16、12、10、8、6、5、4、3，总和为 64。端点使用大整数精确计算。" :
    "模型先按分数降序取候选，剔除拼接后不能恢复原分词的词元，再调温并归一化。区间按概率降序排列。";
  $("context-editor").hidden = $("settings").hidden = demo;
  $("context-preview").parentElement.hidden = demo;
  if ($("legacy-options")) $("legacy-options").hidden = demo;
  $("raw-length").max = demo ? 512 : 4096;
  $("raw-length").value = "";
  $("text-input").value = "";
  if (demo) {
    state.ready = true;
    state.defaults = demoCodec.defaults;
    fillConfig(state.defaults);
    $("model-status").textContent = "在线演示 · 固定词表";
    $("status-dot").className = "status-dot ready";
  } else {
    if (status) applyStatus(status);
    else pollStatus();
    pollTimer = setInterval(pollStatus, 3500);
  }
  setMode("encode");
  updateButtons();
  updateSource();
}
function applyStatus(data) {
  if (data.ready && !data.raw_protocol) throw Error("请更新本机项目并重启服务。");
  state.ready = data.ready;
  state.busy = data.busy;
  if (!state.defaults && data.defaults) {
    $("max-tokens-input").max = data.token_limit;
    state.defaults = data.defaults;
    if (!state.importedProtocol) fillConfig(data.defaults);
  }
  $("model-status").textContent = data.error ? "模型载入失败" : !data.ready ? "正在载入模型…" :
    data.model + (data.busy ? " · 正在计算" : " · 已就绪");
  $("status-dot").className = "status-dot " + (data.error ? "failed" : data.ready ? "ready" : "");
  if (data.error) showError(data.error);
}
async function fetchStatus() {
  const response = await fetch(api + "/api/status", {cache: "no-store", credentials: "omit",
    redirect: "error", signal: AbortSignal.timeout(5000)});
  if (!response.ok) throw Error("模型服务不可用。");
  return response.json();
}
async function pollStatus() {
  if (demo || state.running) return;
  const version = ++statusVersion;
  try {
    const data = await fetchStatus();
    if (version !== statusVersion) return;
    applyStatus(data);
  } catch (e) {
    if (version !== statusVersion) return;
    state.ready = false;
    $("model-status").textContent = "本机服务未连接";
    $("status-dot").className = "status-dot failed";
    if (e.message.startsWith("请更新")) showError(e.message);
  }
  updateButtons();
}
$("engine-switch").addEventListener("click", () => {
  if (state.running) return;
  if (!demo) { configureEngine(true); return; }
  $("connect-error").hidden = true;
  $("connect-dialog").showModal();
});
$("connect-now").addEventListener("click", async () => {
  $("connect-now").disabled = true;
  try {
    const status = await fetchStatus();
    if (!$("connect-dialog").open) return;
    if (!status.raw_protocol || status.error) throw Error(status.error || "请更新本机项目并重启服务。");
    $("connect-dialog").close();
    configureEngine(false, status);
  } catch (e) {
    $("connect-error").textContent = e instanceof TypeError || e.name === "TimeoutError" ?
      "未连接。请确认用 --pages 启动了服务，或点击上面的本机地址直接使用。" : e.message;
    $("connect-error").hidden = false;
  } finally { $("connect-now").disabled = false; }
});
for (const key of ["raw-length", "source-codec"]) {
  $(key).addEventListener("input", dropProtocol);
}

function stopPlayback() {
  clearInterval(state.timer);
  state.timer = null;
  $("play-button").textContent = "播放";
}
function resetView() {
  stopPlayback();
  document.querySelector(".workspace").classList.remove("has-steps");
  state.steps = []; state.index = -1; state.result = null; state.source = null;
  state.protocol = null; state.follow = true;
  for (const name of ["bits", "interval", "confirmation"]) {
    $(name + "-empty").hidden = false;
    $(name + "-view").hidden = true;
  }
  $("finish-explanation").hidden = true;
  $("result-card").hidden = true;
  $("candidate-count").textContent = "等待模型计算";
  $("confirmed-count").textContent = "0 位";
  $("text-count").textContent = "0 个词元";
  $("current-text").textContent = "";
  $("token-history").replaceChildren();
  const empty = document.createElement("span"); empty.className = "empty-line";
  empty.textContent = "每个词元都可以点击，回到对应步骤。";
  $("token-history").append(empty);
  $("candidate-search").value = "";
  showError("");
  setRunState("等待输入");
  updateControls(); updateSettings();
}
function setMode(mode) {
  if (state.running) return;
  if (mode !== state.mode) dropProtocol();
  if (mode === "decode") {
    $("raw-length").value = "";
    $("source-codec").value = "bits";
  }
  state.mode = mode;
  $("encode-tab").classList.toggle("active", mode === "encode");
  $("decode-tab").classList.toggle("active", mode === "decode");
  $("encode-tab").setAttribute("aria-selected", String(mode === "encode"));
  $("decode-tab").setAttribute("aria-selected", String(mode === "decode"));
  $("encode-input").hidden = mode !== "encode";
  $("decode-input").hidden = mode !== "decode";
  $("run-label").textContent = mode === "encode" ? "开始生成文字" : "开始还原消息";
  $("process-title").textContent = mode === "encode" ? "消息 → 比特 → 生成文字" : "生成文字 → 比特 → 消息";
  $("bits-title").textContent = mode === "encode" ? "正在查看哪些比特" : "已经还原哪些比特";
  $("text-title").textContent = mode === "encode" ? "逐步生成的文字" : "逐步读入的文字";
  resetView();
  $("phase-message").textContent = mode === "encode" ? "输入明文或比特串，再开始生成文字。" :
    "导入协议包或粘贴生成文字，逐个词元还原比特和消息。";
}
function updateControls() {
  const n = state.steps.length;
  $("previous-step").disabled = state.index <= 0;
  $("next-step").disabled = state.index >= n - 1;
  $("play-button").disabled = !n;
  $("step-range").disabled = !n;
  $("step-range").max = Math.max(1, n);
  $("step-range").value = state.index + 1;
  $("step-number").textContent = `${Math.max(0, state.index + 1)} / ${n}`;
  $("follow-button").hidden = !state.running || state.follow;
}
function chooseStep(index, manual = true) {
  if (!state.steps.length) return;
  if (manual) {stopPlayback(); state.follow = false;}
  state.index = Math.min(state.steps.length - 1, Math.max(0, index));
  renderStep();
}
function queueRender() {
  if (state.pendingRender) return;
  state.pendingRender = true;
  requestAnimationFrame(() => {
    state.pendingRender = false;
    if (state.follow && state.steps.length) {
      state.index = state.steps.length - 1; renderStep();
    } else updateControls();
  });
}
function commonPrefix(left, right, precision) {
  if (right <= left) return "";
  const low = binary(left, precision), high = binary(right - 1, precision);
  let c = 0;
  while (c < precision && low[c] === high[c]) c++;
  // This pinned author implementation retains one bit when both endpoints
  // coincide. Match its actual decisions, including that special case.
  return low.slice(0, state.protocol.canonical_layout ? c : Math.min(c, precision - 1));
}
function renderBits(step) {
  const p = state.protocol.precision;
  const encode = state.mode === "encode";
  const arithmetic = step.kind === "arithmetic";
  const offset = arithmetic ? step.offset : (encode ? state.source.length : step.offset);
  const count = arithmetic ? step.count : 0;
  const known = step.recovered_so_far;
  const rawLength = state.protocol.raw_bits;
  const framed = rawLength === undefined;
  const header = framed ? 32 : 0;
  const checksum = framed && state.protocol.framing !== lengthFraming ? 32 : 0;
  const overhead = header + checksum;
  const payloadSize = framed ? (
    encode ? state.source.length - overhead : known.length >= header ? parseInt(known.slice(0, header), 2) : null
  ) : rawLength;
  const total = payloadSize === null ? Math.max(overhead, offset + p) : payloadSize + overhead;
  for (const legend of document.querySelectorAll("[data-frame-only]")) legend.hidden = !framed;
  $("checksum-legend").hidden = checksum === 0;
  const committed = Math.min(offset + count, total);
  const scanEnd = step.unit ? Math.min(total, offset + Math.max(p, count)) : offset + p;
  const start = Math.max(0, Math.floor((offset - 16) / 32) * 32);
  const end = arithmetic ? Math.min(Math.max(total, scanEnd), Math.max(start + 96, scanEnd)) : total;
  const fragment = document.createDocumentFragment();
  for (let i = start; i < end; i++) {
    const bit = document.createElement("span");
    const section = i < header ? "header" : payloadSize !== null && i < payloadSize + header ? "original" :
      payloadSize !== null && i < total ? "check" : i >= total ? "padding" : "unclassified";
    const char = encode ? state.source[i] ?? "0" : known[i] ?? "·";
    bit.textContent = char;
    bit.className = "bit-cell " + section;
    if (i < offset) bit.classList.add("confirmed");
    if (arithmetic && i >= offset && i < scanEnd) bit.classList.add("window");
    if (i >= offset && i < offset + count) bit.classList.add("new");
    if (char === "·") bit.classList.add("unknown");
    const description = section === "header" ? "记录比特个数" : section === "original" ? "消息比特" :
      section === "check" ? "用于检查" : section === "padding" ? "超出实际编码比特" : "此时尚不知道属于哪一部分";
    bit.title = `第 ${i + 1} 位：${char}；${description}`;
    bit.dataset.position = String(i + 1);
    fragment.append(bit);
  }
  $("bit-grid").replaceChildren(fragment);
  const payloadLabel = state.protocol.payload_format ? "消息比特（含 2 位源编码标记）" : "消息比特";
  const overheadLabel = checksum ? "64 位长度和校验" : "32 位长度";
  $("bit-grid-caption").textContent = `显示第 ${start + 1}–${end} 位。${payloadSize === null ?
    "前 32 位尚未全部还原，此时还不知道消息位数。" :
    framed ? `${payloadLabel} ${number(payloadSize)} 位，加上 ${overheadLabel}，共 ${number(total)} 位。` :
      `按公开长度恢复 ${number(payloadSize)} 位。`}`;
  const overviewTotal = arithmetic ? Math.max(total, scanEnd) : total;
  $("overview-confirmed").style.width = `${100 * committed / overviewTotal}%`;
  $("overview-window").style.left = `${100 * offset / overviewTotal}%`;
  $("overview-window").style.width = arithmetic ? `${100 * (scanEnd - offset) / overviewTotal}%` : "0%";
  $("bits-empty").hidden = true; $("bits-view").hidden = false;
  if (step.unit) {
    $("bit-position").textContent = `从第 ${offset + 1} 位起 · 本步确定 ${count} 位`;
    $("window-label").textContent = encode ? "剩余比特对应的小数" : "本步还原的比特";
    $("window-value").textContent = encode ?
      `0.${step.window_bits.slice(0, p)}${step.window_bits.length > p ? "…" : ""}₂` : step.prefix || "无";
    $("window-integer").textContent = encode ? `换算到 [0, 1) 后约为 ${decimal(step.window_value)}` : "";
    $("scan-explanation").textContent = encode ?
      `蓝框预览剩余比特，深蓝色标出本步确定的比特。编码使用所有剩余位。将剩余小数的范围 ${rangeText(step.suffix_low, step.suffix_high)} 线性映射到 [0, 1)，得到选词用的小数。` :
      `本步之前，剩余小数位于 ${rangeText(step.suffix_low, step.suffix_high)}。深蓝色标出新还原的比特，· 表示尚未确定。`;
    return;
  }
  $("bit-position").textContent = arithmetic ? `第 ${offset + 1}–${offset + p} 位 · P = ${p}` : "原始比特已表示完毕";
  $("window-label").textContent = encode ? "本次查看的 P 位" : "由本词元确定的开头";
  $("window-value").textContent = !arithmetic ? "—" : encode ? step.window_bits : step.prefix + "·".repeat(p - count);
  $("window-integer").textContent = encode && arithmetic ? `= ${number(step.window_value)}` : "";
  $("scan-explanation").textContent = !arithmetic ? "编码过程已结束，接下来的文字用于写完句子。" : encode ?
    `蓝框表示本次查看的 ${p} 位，深蓝色表示本步确定的 ${count} 位。下一步从第 ${offset + count + 1} 位开始；不足 ${p} 位时，临时在右侧补 0。` :
    `解码时不预先知道这 ${p} 位的值。收到本词元后，确定其中开头的 ${count} 位；· 表示仍未确定。${step.last_flush ? "最后一个词元还会按原程序规则补写区间最小整数的其余比特，随后由比特个数和检查值判定最终结果。" : ""}`;
}
function renderCandidates(step) {
  const arithmetic = step.kind === "arithmetic";
  const candidates = step.candidates;
  const chosen = candidates[step.selected];
  $("chosen-token").textContent = printable(chosen.text);
  $("choice-label").textContent = state.mode === "encode" ? "选中的词元" : "本步收到的词元";
  $("current-interval").textContent = arithmetic ? `[${number(step.a)}, ${number(step.b)})` : "本步不划分区间";
  $("choice-probability-label").textContent = arithmetic ? "选中词元的区间占比" : "选中词元的调整后概率";
  $("chosen-share").textContent = percent(arithmetic ? chosen.share : chosen.p_adjusted);
  $("candidate-count").textContent = arithmetic ?
    (step.fallback ? "二分保底" : `${candidates.length} 个候选 · 选中区间 ${step.selected + 1}`) : "继续写到句末 · 选择第 1 项";
  $("table-caption").textContent = arithmetic ? "本步保留的全部候选" : `概率最高的 ${candidates.length} 项`;
  $("probability-help").hidden = !arithmetic || !!step.fallback;
  $("unit-probability-help").hidden = !step.unit;
  $("canonical-probability-help").hidden = !!step.unit || !state.protocol.canonical_layout;
  $("original-probability-help").hidden = !!state.protocol.canonical_layout;
  $("candidate-inspection").hidden = !arithmetic;
  const bar = document.createDocumentFragment();
  for (const [index, candidate] of candidates.entries()) {
    const width = arithmetic ? candidate.share : candidate.p_adjusted;
    if (!(width > 0)) continue;
    const segment = document.createElement("div");
    segment.className = "interval-segment" + (index === step.selected ? " selected" : "");
    segment.style.width = `${width * 100}%`;
    segment.title = arithmetic ? `${printable(candidate.text)} 区间 ${candidateRange(step, candidate)}，占 ${percent(width)}` :
      `${printable(candidate.text)}：调整后概率 ${percent(width)}`;
    bar.append(segment);
  }
  $("interval-bar").replaceChildren(bar);
  $("axis-start").textContent = arithmetic ? number(step.a) : "0%";
  $("axis-end").textContent = arithmetic ? number(step.b) : "100%";
  const marker = $("integer-marker");
  marker.hidden = !arithmetic || state.mode !== "encode";
  if (!marker.hidden) {
    marker.style.left = `${100 * (step.window_value - step.a) / (step.b - step.a)}%`;
    marker.title = step.unit ? `当前小数约为 ${decimal(step.window_value)}` :
      `当前 ${state.protocol.precision} 位对应的整数 ${step.window_value}`;
  }
  if (step.unit) {
    const action = state.mode === "encode" ?
      `竖线表示当前小数，约为 ${decimal(step.window_value)}。它落在词元 ${printable(chosen.text)} 的区间 ${candidateRange(step, chosen)} 内。` :
      `收到词元 ${printable(chosen.text)}，可知当前小数在 ${candidateRange(step, chosen)} 内。`;
    $("interval-explanation").textContent = action + (step.fallback ?
      "本步使用二分保底，分界点对应剩余小数的 1/2，确保至少能确定一位。" :
      "下一步把选中区间线性放大到 [0, 1)。表中十进制端点为近似值。");
  } else $("interval-explanation").textContent = !arithmetic ? "此处条形表示调整后概率；尾部灰色空白对应未列出的低概率词元。本步没有整数划分。" : state.mode === "encode" ?
    `竖线表示整数 ${number(step.window_value)}，它位于词元 ${printable(chosen.text)} 的区间 [${number(chosen.left)}, ${number(chosen.right)}) 中，因此选择这个词元。` :
    `收到词元 ${printable(chosen.text)} 后，定位它的区间 [${number(chosen.left)}, ${number(chosen.right)})。本步只知道区间，不能据此知道编码时所用整数的确切值。`;
  const query = $("candidate-search").value.trim().toLowerCase();
  const rows = document.createDocumentFragment();
  for (const [index, candidate] of candidates.entries()) {
    if (query && !(candidate.text.toLowerCase().includes(query) || String(candidate.id).includes(query))) continue;
    const row = document.createElement("tr");
    row.dataset.rank = candidate.rank;
    if (index === step.selected) row.className = "selected";
    const values = [`${candidate.rank} / ${candidate.id}`, printable(candidate.text), percent(candidate.p_model),
      percent(candidate.p_adjusted), arithmetic ? candidateRange(step, candidate) : "—",
      arithmetic ? percent(candidate.share) : "—", step.unit ? candidate.prefix || "无" : arithmetic && candidate.width ?
        commonPrefix(candidate.left, candidate.right, state.protocol.precision) || "无" : "—"];
    values.forEach((value, i) => {
      const cell = document.createElement("td"); cell.textContent = value;
      if (i === 0) cell.className = "rank-label";
      if (i === 1) {
        cell.className = "token-cell";
        if (arithmetic) {
          const button = document.createElement("button");
          button.className = "candidate-button"; button.type = "button"; button.textContent = value;
          button.setAttribute("aria-label", `查看候选第 ${candidate.rank} 项的二进制端点`);
          button.addEventListener("click", () => inspectCandidate(candidate, step));
          cell.replaceChildren(button);
        }
      }
      if (i === 6) cell.className = "candidate-prefix";
      row.append(cell);
    });
    if (step.unit) row.title = `映回剩余小数的范围 ${rangeText(candidate.low, candidate.high)}，点击词元查看二进制展开`;
    else if (arithmetic) row.title = candidate.width ?
      `最小整数：${binary(candidate.left, state.protocol.precision)}\n最大整数：${binary(candidate.right - 1, state.protocol.precision)}\n包含 ${number(candidate.width)} 个整数` : "空区间，不能选中";
    rows.append(row);
  }
  $("candidate-rows").replaceChildren(rows);
  if (arithmetic) inspectCandidate(chosen, step);
  $("interval-empty").hidden = true; $("interval-view").hidden = false;
}
function inspectCandidate(candidate, step) {
  const p = state.protocol.precision;
  $("inspection-caption").textContent = `查看区间 ${step.candidates.indexOf(candidate) + 1} 的 ${printable(candidate.text)} · 本步实际选中区间 ${step.selected + 1}。`;
  $("inspection-left-label").textContent = step.unit ? "映回后的左端" : "最小整数的二进制";
  $("inspection-right-label").textContent = step.unit ? "从区间内逼近右端" : "最大整数的二进制";
  if (step.unit) {
    const prefix = candidate.prefix;
    endpoint($("inspection-lower"), candidate.lower_bits, prefix.length, true);
    endpoint($("inspection-upper"), candidate.upper_bits, prefix.length, true);
    $("inspection-prefix").textContent = `词元区间 ${candidateRange(step, candidate)} 映回 ${rangeText(candidate.low, candidate.high)}，共同前缀为 ${prefix || "空串"}（${prefix.length} 位）。`;
    return;
  }
  if (!candidate.width) {
    $("inspection-lower").textContent = "—"; $("inspection-upper").textContent = "—";
    $("inspection-prefix").textContent = "该区间没有整数，不能选中。"; return;
  }
  const prefix = commonPrefix(candidate.left, candidate.right, p);
  endpoint($("inspection-lower"), binary(candidate.left, p), prefix.length);
  endpoint($("inspection-upper"), binary(candidate.right - 1, p), prefix.length);
  $("inspection-prefix").textContent = `包含 ${number(candidate.width)} 个整数；本程序在选中此项时确定 ${prefix.length} 位：${prefix || "无"}。` +
    (candidate.width === 1 && !state.protocol.canonical_layout ? `两端的 ${p} 位全部相同，作者协议在这一特殊情形确定前 ${p - 1} 位。` : "");
}
function endpoint(element, bits, count, fraction = false) {
  const prefix = document.createElement("b"); prefix.textContent = bits.slice(0, count);
  element.replaceChildren(fraction ? "0." : "", prefix, bits.slice(count), fraction ? "…₂" : "");
}
function renderConfirmation(step) {
  const arithmetic = step.kind === "arithmetic";
  $("confirmation-empty").hidden = true;
  $("confirmation-view").hidden = !arithmetic;
  $("finish-explanation").hidden = arithmetic;
  $("confirmed-count").textContent = `${step.count} 位`;
  if (!arithmetic) return;
  $("next-interval-label").textContent = step.unit ? "去掉共同前缀后，剩余小数的取值范围" : "去掉已确定的开头比特，再补足 P 位";
  if (step.unit) {
    const selected = step.candidates[step.selected];
    const common = selected.prefix;
    $("lower-label").textContent = `左端 ≈ ${decimal(selected.low)}`;
    $("upper-label").textContent = `右端内侧 ≈ ${decimal(selected.high)}`;
    endpoint($("lower-binary"), step.lower_bits, common.length, true);
    endpoint($("upper-binary"), step.upper_bits, common.length, true);
    $("confirmed-bits").textContent = step.prefix || "无";
    $("confirmation-explanation").textContent =
      `将本步区间映回 ${rangeText(selected.low, selected.high)}。右端点不属于区间，比较时从区间内逼近它。` +
      (common ? `区间内所有小数的前 ${common.length} 位相同。` : "区间跨过 1/2，没有共同前缀。") +
      (step.tail ? `结合消息长度，只剩一个可能的有限二进制小数，还能确定末尾的 ${step.tail}。` :
        step.count < common.length ? `只取消息长度所需的前 ${step.count} 位。` : "");
    $("next-interval").textContent = rangeText(step.next_low, step.next_high);
    $("next-interval-row").hidden = !!step.tail || step.count < common.length || step.recovered_so_far.length === state.protocol.raw_bits;
    return;
  }
  $("lower-label").textContent = `最小整数 ${number(step.lower)}`;
  $("upper-label").textContent = `最大整数 ${number(step.upper - 1)}`;
  endpoint($("lower-binary"), step.lower_bits, step.count);
  endpoint($("upper-binary"), step.upper_bits, step.count);
  $("confirmed-bits").textContent = step.prefix || "无";
  $("confirmation-explanation").textContent = step.count ?
    `两端开头相同的 ${step.count} 位为 ${step.prefix}。区间内每个整数都有这个开头。${state.mode === "decode" ? "将这些比特按顺序写到已还原比特的右侧。" : "下一步将本次查看的起点向右移同样多位。"}` :
    "两端的第一位就不同，本步没有确定新的比特，下一步查看的起点保持不动。";
  if (step.last_flush) $("confirmation-explanation").textContent +=
    `这是收到的最后一个词元。原程序另将最小整数的全部 ${state.protocol.precision} 位写入还原结果；超出记录个数和检查值所需的比特最终会被去掉。`;
  if (step.lower_bits === step.upper_bits && !state.protocol.canonical_layout) $("confirmation-explanation").textContent +=
    `两端全部 ${state.protocol.precision} 位相同；作者程序在这一特殊情形只确定前 ${state.protocol.precision - 1} 位。`;
  $("next-interval").textContent = `[${number(step.next_a)}, ${number(step.next_b)})`;
  $("next-interval-row").hidden = step.last_flush;
}
function renderHistory() {
  const history = $("token-history");
  const fragment = document.createDocumentFragment();
  state.steps.forEach((step, index) => {
    const chip = document.createElement("button");
    const token = step.candidates[step.selected];
    chip.type = "button";
    chip.className = "token-chip" + (index === state.index ? " current" : index > state.index ? " future" : "") +
      (step.kind === "finish" ? " tail" : "");
    chip.textContent = token.text.replace(/ /g, "·").replace(/\n/g, "↵");
    chip.title = `第 ${index + 1} 步；编号 ${token.id}；${printable(token.text)}`;
    chip.setAttribute("aria-label", `查看第 ${index + 1} 步`);
    chip.addEventListener("click", () => chooseStep(index));
    fragment.append(chip);
  });
  history.replaceChildren(fragment);
}
function renderStep() {
  const step = state.steps[state.index];
  if (!step || !state.protocol) return;
  renderBits(step); renderCandidates(step); renderConfirmation(step); renderHistory();
  $("text-count").textContent = `本步为第 ${state.index + 1} 个词元`;
  $("context-preview").textContent = state.protocol.context;
  $("current-text").textContent = step.text_so_far;
  updateControls();
}
function showResult(result) {
  if (result.protocol.raw_bits !== undefined) {
    result.source_encoding = formats[activeEncoding];
    result.plaintext = decodeSource(result.bits, activeEncoding);
    if (result.packet) result.packet.source_encoding = activeEncoding;
  }
  state.result = result;
  const encoding = result.mode === "encode";
  const hasText = typeof result.plaintext === "string";
  const showBits = encoding || hasText;
  $("result-title").textContent = encoding ? "生成文字已通过还原检查" : hasText ? "明文已还原" : "原始比特已还原";
  $("result-badge").textContent = encoding ? "逐位核对通过 ✓" :
    result.protocol.framing?.includes("crc32(") ? "CRC32 验证通过 ✓" : "已还原";
  const rate = (result.bits.length / result.tokens).toFixed(3);
  $("result-summary").textContent =
    `${result.source_encoding || "比特串"} · ${number(result.bits.length)} 位 · ${result.tokens} 个词元 · ${rate} 位/词元 · ${result.seconds.toFixed(1)} 秒`;
  $("result-value-label").textContent = encoding ? "生成的文字（保留首尾空格）" : hasText ? "还原的明文" : "还原的原始比特串";
  $("result-value").value = resultValue(result);
  $("result-value").classList.toggle("mono", !encoding && !hasText);
  $("result-bits-section").hidden = !showBits;
  $("result-bits-label").textContent = encoding ? "源编码比特串" : "还原的源编码比特串";
  $("result-bits").value = showBits ? result.bits : "";
  $("decode-result").hidden = !encoding;
  $("download-result").textContent = encoding ? "下载协议包" : hasText ? "下载明文" : "下载比特串";
  $("download-bits").hidden = encoding || !hasText;
  $("result-note").textContent = encoding ?
    "下载的 JSON 协议包保存生成文字与公开设置，可以在还原消息页直接导入。" :
    "本次还原使用收到的文字和约定设置。";
  if (result.protocol.raw_bits !== undefined) {
    $("result-note").textContent = result.mode === "encode" ?
      "另行约定 " + result.bits.length + " 位和" + result.source_encoding + "。协议包已保存它们，无需把长度或编码标记写入续写。" :
      "已按约定位数还原。消息不含校验位，请确认所用上文和源编码一致。";
    if (demo) $("result-summary").textContent = "固定词表演示 · " + $("result-summary").textContent;
  }
  $("result-card").hidden = false;
  setRunState("已完成", "done");
  $("phase-message").textContent = "计算完成。可以拖动上方进度条，逐步查看全过程。";
  if (state.follow) {state.follow = false; chooseStep(0, false);}
}
function resultValue(result) {
  return result.mode === "encode" ? result.text : result.plaintext ?? result.bits;
}
function receive(event) {
  if (event.type === "start") {
    document.querySelector(".workspace").classList.add("has-steps");
    state.protocol = event.protocol; state.source = event.source_bits;
    $("context-preview").textContent = event.protocol.context;
  } else if (event.type === "step") {
    state.steps.push(event); queueRender();
    $("phase-message").textContent = `正在计算第 ${event.step} 步。${event.kind === "finish" ? "比特已表示完毕，正在继续写到句末。" : "可以切换步骤查看；点击“跟随计算”返回最新一步。"}`;
  } else if (event.type === "phase") {
    $("phase-message").textContent = event.message;
  } else if (event.type === "result") {
    showResult(event);
  } else if (event.type === "error") {
    throw new Error(event.message);
  }
}
async function run(event) {
  event.preventDefault();
  if (state.running || !state.ready || state.busy) return;
  const encoding = state.mode === "encode";
  const inputKind = $("input-kind").value;
  const value = encoding ? $("source-input").value : $("text-input").value;
  if (encoding && inputKind === "bits" && /[^01\s]/.test(value)) {
    showError("比特串只能包含 0、1 和空白。"); return;
  }
  if (state.mode === "decode" && !value) {showError("请粘贴要还原的文字续写。"); return;}
  resetView();
  statusVersion++;
  const config = readConfig();
  state.running = true; state.follow = true;
  state.controller = new AbortController();
  for (const input of $("input-form").querySelectorAll("textarea,input,select,button")) input.disabled = true;
  $("stop-button").disabled = false;
  updateButtons();
  setRunState("计算中", "running");
  $("phase-message").textContent = "正在计算第一个词元的概率…";
  try {
    const body = {mode: state.mode, value, config};
    if (!encoding && state.importedProtocol) {
      body.protocol = state.importedProtocol;
      activeEncoding = $("source-codec").value;
      if (state.importedPacket) body.packet = state.importedPacket;
    } else if (encoding) {
      const source = sourceBits(value, inputKind);
      if (!source.bits.length || source.bits.length > config.max_tokens) {
        throw Error("输入的消息应为 1 至 " + config.max_tokens + " 位。");
      }
      activeEncoding = source.code;
      body.value = source.bits;
      body.raw_bits = source.bits.length;
    } else {
      activeEncoding = $("source-codec").value;
      body.raw_bits = Number($("raw-length").value);
      if (!Number.isInteger(body.raw_bits) || body.raw_bits < 1 || body.raw_bits > config.max_tokens)
        throw Error("请填写正确的约定长度，或导入协议包。");
    }
    if (demo) {
      demoCodec.run(body.mode, body.value, body.protocol?.raw_bits ?? body.raw_bits, receive);
      return;
    }
    const response = await fetch(api + "/api/run", {method: "POST", credentials: "omit", redirect: "error", headers: {"Content-Type": "application/json"},
      body: JSON.stringify(body), signal: state.controller.signal});
    if (!response.ok) throw new Error((await response.json()).error || "计算请求失败。");
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let pending = "";
    while (true) {
      const {value: bytes, done} = await reader.read();
      pending += decoder.decode(bytes || new Uint8Array(), {stream: !done});
      let end;
      while ((end = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, end); pending = pending.slice(end + 1);
        if (line) receive(JSON.parse(line));
      }
      if (done) break;
    }
    if (!state.result) throw new Error("计算中断，尚未得到通过检查的结果。");
  } catch (error) {
    if (error.name === "AbortError") {
      setRunState("已停止");
      $("phase-message").textContent = "已停止；仍可查看已计算的步骤。尚未得到通过检查的结果。";
    } else {
      showError(error.message); setRunState("未完成", "failed");
      $("error-banner").scrollIntoView({block: "nearest"});
      $("phase-message").textContent = "本次计算未得到通过检查的结果。已计算的步骤仍可查看。";
      state.controller.abort();
    }
  } finally {
    state.running = false;
    for (const input of $("input-form").querySelectorAll("textarea,input,select,button")) input.disabled = false;
    if (state.follow && state.steps.length) {state.index = state.steps.length - 1; renderStep();}
    updateButtons(); updateControls();
    if (state.result) $("result-card").scrollIntoView({block: "nearest"});
    await pollStatus();
  }
}
function download(name, contents, type) {
  const url = URL.createObjectURL(new Blob([contents], {type}));
  const anchor = document.createElement("a"); anchor.href = url; anchor.download = name;
  document.body.append(anchor); anchor.click(); anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function readJsonFile(input) {
  const file = input.files[0];
  if (!file) return null;
  input.value = "";
  if (file.size > 200000) throw new Error("JSON 文件过大。");
  try {return JSON.parse(await file.text());} catch (_) {throw new Error("文件不是有效的 JSON。");}
}
function checkImportedProtocol(protocol) {
  if (!protocol || typeof protocol !== "object" || typeof protocol.context !== "string" ||
    !["precision", "temperature", "topk", "max_tokens"].every(k => Number.isFinite(protocol[k])))
    throw new Error("未找到完整的公开设置。请选择本程序导出的协议包或设置 JSON。");
  if (demo !== (protocol.engine === demoCodec.engine))
    throw Error(demo ? "这是本机模型协议包，请先连接相应的本机模型。" : "这是在线演示协议包，请先切回固定词表。");
  if (protocol.raw_bits !== undefined && (!Number.isInteger(protocol.raw_bits) || protocol.raw_bits < 1 || protocol.raw_bits > (demo ? 512 : 4096)))
    throw Error("协议包中的消息长度无效。");
  if (demo && (!protocol.raw_bits || protocol.canonical_layout !== "canonical-unit-original-order-v2" ||
      Object.entries(demoCodec.defaults).some(([k, v]) => protocol[k] !== v)))
    throw Error("演示协议与本页词表不一致。");
  $("raw-fields").hidden = protocol.raw_bits === undefined;
  $("raw-length").value = protocol.raw_bits ?? "";
  $("source-codec").value = "bits";
  state.importedPacket = null;
  state.importedProtocol = protocol;
  fillConfig(protocol);
  $("import-status").textContent = "已导入约定设置。运行时还会检查模型与程序版本。";
}

function loadPacket(packet) {
  if (!packet || typeof packet.text !== "string") throw new Error("协议包里缺少生成文字。");
  const version = packet.version ?? 1, schema = packet.schema ?? null;
  if (!((version === 1 && schema === null) || (version === 2 && schema === "stegolab.packet"))) {
    throw new Error("不支持此协议包的格式或版本。");
  }
  const code = packet.source_encoding ?? "bits";
  if (typeof code !== "string" || !Object.hasOwn(formats, code)) throw Error("协议包中的源编码无效。");
  checkImportedProtocol(packet.protocol);
  $("source-codec").value = code;
  state.importedPacket = packet;
  $("text-input").value = packet.text;
  $("import-status").textContent = "已导入生成文字和公开设置，可以开始还原。";
}

function updateSource() {
  const input = $("source-input");
  const bitsMode = $("input-kind").value === "bits";
  const value = input.value;
  input.classList.toggle("mono", bitsMode);
  input.placeholder = bitsMode ? "例如 00010100100" : "输入要编码的中文或英文";
  $("source-help").textContent = bitsMode ? "输入 0 和 1，允许用空白分隔。" : "按比特数自动选择源编码。";
  try {
    const source = sourceBits(value, bitsMode ? "bits" : "text");
    $("bit-count").textContent = source.bits.length + " 位";
    if (!bitsMode) $("source-help").textContent = formats[source.code] + " · 不含长度与类型标记";
  } catch {
    $("bit-count").textContent = "含非 0/1 字符";
  }
}

$("encode-tab").addEventListener("click", () => setMode("encode"));
$("decode-tab").addEventListener("click", () => setMode("decode"));
$("input-form").addEventListener("submit", run);
$("stop-button").addEventListener("click", () => state.controller?.abort());
$("source-input").addEventListener("input", updateSource);
$("input-kind").addEventListener("change", updateSource);
$("text-input").addEventListener("input", () => {
  if (state.importedPacket) {
    state.importedPacket = null;
    $("import-status").textContent = "使用当前填写的文字及已导入的公开设置。";
  }
});
$("example-button").addEventListener("click", () => {
  $("source-input").value = $("input-kind").value === "bits" ? "10110" : demo ? "Hi" : "Meet me at 6 am.";
  updateSource(); showError("");
});
for (const id of ["context-input", "precision-input", "temperature-input", "topk-input", "max-tokens-input"]) {
  $(id).addEventListener("input", () => {
    dropProtocol();
    $("import-status").textContent = "设置已手动修改；须与编码时一致。";
    updateSettings();
  });
}
$("reset-settings").addEventListener("click", () => {
  dropProtocol();
  if (state.defaults) fillConfig(state.defaults);
  $("import-status").textContent = "已恢复默认设置。";
});
$("reset-context").addEventListener("click", () => {
  if (!state.defaults) return;
  $("context-input").value = state.defaults.context;
  $("context-input").dispatchEvent(new Event("input"));
});
$("previous-step").addEventListener("click", () => chooseStep(state.index - 1));
$("next-step").addEventListener("click", () => chooseStep(state.index + 1));
$("step-range").addEventListener("input", () => chooseStep(Number($("step-range").value) - 1));
$("follow-button").addEventListener("click", () => {stopPlayback(); state.follow = true; chooseStep(state.steps.length - 1, false);});
$("play-button").addEventListener("click", () => {
  if (state.timer) {stopPlayback(); return;}
  state.follow = false;
  if (state.index === state.steps.length - 1) chooseStep(0, false);
  $("play-button").textContent = "暂停";
  state.timer = setInterval(() => {
    if (state.index < state.steps.length - 1) chooseStep(state.index + 1, false);
    else if (!state.running) stopPlayback();
  }, 900);
});
$("candidate-search").addEventListener("input", () => {
  if (state.steps.length) renderCandidates(state.steps[state.index]);
});
$("locate-selected").addEventListener("click", () => {
  $("candidate-search").value = "";
  if (state.steps.length) {
    renderCandidates(state.steps[state.index]);
    const row = $("candidate-rows").querySelector(".selected");
    const container = $("candidate-rows").closest(".candidate-table-scroll");
    if (row) container.scrollTop = row.offsetTop - container.offsetTop - 80;
  }
});
$("copy-result").addEventListener("click", async () => {
  const result = state.result;
  if (!result) return;
  try {
    await navigator.clipboard.writeText(resultValue(result));
    $("copy-result").textContent = "已复制 ✓";
    setTimeout(() => $("copy-result").textContent = "复制结果", 1500);
  } catch (_) {
    $("result-value").select();
    $("result-note").textContent = "结果已选中，请按 Ctrl+C 复制，保留首尾空格。";
  }
});
$("download-result").addEventListener("click", () => {
  const result = state.result; if (!result) return;
  if (result.mode === "encode") {
    download("stegolab-packet.json", JSON.stringify(result.packet, null, 2), "application/json");
  } else {
    const name = typeof result.plaintext === "string" ? "recovered-message.txt" : "recovered-bits.txt";
    download(name, resultValue(result), "text/plain;charset=utf-8");
  }
});
$("download-bits").addEventListener("click", () => {
  if (state.result) download("recovered-bits.txt", state.result.bits, "text/plain");
});
$("decode-result").addEventListener("click", () => {
  const result = state.result; if (!result) return;
  setMode("decode");
  loadPacket(result.packet);
  $("text-input").focus();
  window.scrollTo({top: 0, behavior: "smooth"});
});
$("import-bundle").addEventListener("click", () => $("bundle-input").click());
$("import-protocol").addEventListener("click", () => $("protocol-input").click());
$("bundle-input").addEventListener("change", async () => {
  try {
    const data = await readJsonFile($("bundle-input")); if (!data) return;
    loadPacket(data); showError("");
  } catch (error) {showError(error.message);}
});
$("protocol-input").addEventListener("change", async () => {
  try {
    const data = await readJsonFile($("protocol-input")); if (!data) return;
    if (typeof data.text === "string") {
      setMode("decode");
      loadPacket(data);
    } else checkImportedProtocol(data.protocol || data);
    showError("");
  } catch (error) {showError(error.message);}
});
if (hosted) $("source-input").value = "Hi";
configureEngine(hosted);

// src/adapters/htmlLines.ts
/** 1行の区切りになる要素（この要素の前後で行を区切る） */
var BLOCK_TAGS = /* @__PURE__ */ new Set([
	"DIV",
	"P",
	"H1",
	"H2",
	"H3",
	"H4",
	"H5",
	"H6",
	"TABLE",
	"TR",
	"UL",
	"OL",
	"LI",
	"BLOCKQUOTE"
]);
function walkNode(node, b, special) {
	const walk = (n) => walkNode(n, b, special);
	if (node.nodeType === Node.TEXT_NODE) {
		b.appendText(node);
		return;
	}
	if (node.nodeType !== Node.ELEMENT_NODE) return;
	const el = node;
	const tag = el.tagName.toUpperCase();
	if (special?.(el, b, walk)) return;
	if (tag === "BR") {
		b.endLine();
		return;
	}
	if (tag === "SCRIPT" || tag === "STYLE" || tag === "IMG") return;
	if (tag === "RUBY") {
		const start = b.length;
		let reading = "";
		for (const c of Array.from(el.childNodes)) {
			const ct = c.nodeType === Node.ELEMENT_NODE ? c.tagName.toUpperCase() : "";
			if (ct === "RT") {
				reading += c.textContent ?? "";
				b.markElement(c, start);
			} else if (ct === "RP") b.markElement(c, start);
			else walk(c);
		}
		b.addRuby(start, b.length, reading.trim());
		return;
	}
	if (tag === "RT" || tag === "RP") return;
	const isBlock = BLOCK_TAGS.has(tag);
	if (isBlock) b.endLineIfAny();
	for (const c of Array.from(el.childNodes)) walk(c);
	if (isBlock) b.endLineIfAny();
}
// src/adapters/textMap.ts
var TextMap = class {
	/** 行ごとの Segment（行の中の位置の順）。番号は組み立てたときの行の番号 */
	byLine = [];
	byNode = /* @__PURE__ */ new WeakMap();
	/** テキストを持たない要素（ルビの読み、外字の画像など）の、行の中の位置 */
	byElement = /* @__PURE__ */ new WeakMap();
	/** 先頭の空行を取り除いた分のずれと、残った行の数 */
	shift = 0;
	count = 1e400;
	addSegment(seg) {
		(this.byLine[seg.line] ??= []).push(seg);
		this.byNode.set(seg.node, seg);
	}
	addElement(el, point) {
		this.byElement.set(el, point);
	}
	/** 先頭の shift 行を取り除き、count 行だけを残したことを記録する */
	trim(shift, count) {
		this.shift = shift;
		this.count = count;
	}
	/** 組み立てたときの行の番号を、取り除いた後の番号に直す。取り除いた行なら null */
	toLine(built) {
		const n = built - this.shift;
		return n >= 0 && n < this.count ? n : null;
	}
	point(built, offset) {
		const line = this.toLine(built);
		return line === null ? null : {
			line,
			offset
		};
	}
	/** 画面上の位置を、行の中の位置に直す。本文の外なら null */
	locate(node, offset) {
		const seg = this.byNode.get(node);
		if (seg) {
			let k = seg.nodeOffsets.findIndex((o) => o >= offset);
			if (k === -1) k = seg.nodeOffsets.length;
			return this.point(seg.line, seg.lineStart + k);
		}
		if (node.nodeType === Node.ELEMENT_NODE && node.childNodes.length > 0) {
			const child = node.childNodes[Math.min(offset, node.childNodes.length - 1)];
			const found = this.firstPointIn(child);
			if (found) return found;
		}
		for (let n = node; n; n = n.parentNode) {
			const p = this.byElement.get(n);
			if (p) return this.point(p.line, p.offset);
			const s = this.byNode.get(n);
			if (s) return this.point(s.line, s.lineStart);
		}
		return null;
	}
	firstPointIn(node) {
		const seg = this.byNode.get(node);
		if (seg) return this.point(seg.line, seg.lineStart);
		const p = this.byElement.get(node);
		if (p) return this.point(p.line, p.offset);
		for (const c of Array.from(node.childNodes)) {
			const found = this.firstPointIn(c);
			if (found) return found;
		}
		return null;
	}
	/** 行の中の位置を、画面上の位置に直す（「この場所へ」に使う） */
	resolve(line, offset) {
		if (line < 0 || line >= this.count) return null;
		const segs = this.byLine[line + this.shift];
		if (!segs || segs.length === 0) return null;
		for (const s of segs) {
			const k = offset - s.lineStart;
			if (k >= 0 && k < s.nodeOffsets.length) return {
				node: s.node,
				offset: s.nodeOffsets[k]
			};
		}
		const next = segs.find((s) => s.lineStart >= offset);
		if (next) return {
			node: next.node,
			offset: next.nodeOffsets[0] ?? 0
		};
		const last = segs[segs.length - 1];
		const end = last.nodeOffsets.length > 0 ? last.nodeOffsets[last.nodeOffsets.length - 1] + 1 : 0;
		return {
			node: last.node,
			offset: end
		};
	}
};
/** 行の並びを、DOM をたどりながら組み立てる */
var LineBuilder = class {
	lines = [];
	map = new TextMap();
	text = "";
	rubies = [];
	kind;
	/** この行に注記があったか（注記だけの行は捨てる。青空文庫のテキスト版と同じ扱い） */
	hadNote = false;
	pending = [];
	pendingElements = [];
	/** 今の行の文字数 */
	get length() {
		return this.text.length;
	}
	/** テキストのノードの文字を今の行に加える。改行の文字（\r \n）は画面に出ないので除く */
	appendText(node) {
		const data = node.data;
		const offsets = [];
		let s = "";
		for (let i = 0; i < data.length; i++) {
			const c = data[i];
			if (c === "\n" || c === "\r") continue;
			s += c;
			offsets.push(i);
		}
		if (s.length === 0) return;
		this.pending.push({
			node,
			line: -1,
			lineStart: this.text.length,
			nodeOffsets: offsets
		});
		this.text += s;
	}
	/** テキストのノードがない文字（外字の画像の「※」など）を加える */
	appendChar(c, el) {
		this.pendingElements.push({
			el,
			offset: this.text.length
		});
		this.text += c;
	}
	/** 要素を、今の行の今の位置に登録する（ルビの読みをタップしたときなど） */
	markElement(el, offset = this.text.length) {
		this.pendingElements.push({
			el,
			offset
		});
	}
	addRuby(start, end, reading) {
		if (end > start && reading) this.rubies.push({
			start,
			end,
			reading
		});
	}
	noteSeen() {
		this.hadNote = true;
	}
	setKind(kind) {
		this.kind = kind;
	}
	/** 今の行に何か入っているか */
	get isEmpty() {
		return this.text.length === 0 && !this.kind && !this.hadNote;
	}
	/** 今の行を確定する */
	endLine() {
		if (this.text.length === 0 && this.hadNote && !this.kind) {
			this.reset();
			return;
		}
		const line = this.lines.length;
		this.lines.push({
			text: this.text,
			rubies: this.rubies,
			...this.kind ? { kind: this.kind } : {}
		});
		for (const s of this.pending) {
			s.line = line;
			this.map.addSegment(s);
		}
		for (const e of this.pendingElements) this.map.addElement(e.el, {
			line,
			offset: e.offset
		});
		this.reset();
	}
	/** 今の行に何か入っていれば確定する（ブロック要素の境目で使う） */
	endLineIfAny() {
		if (!this.isEmpty) this.endLine();
	}
	reset() {
		this.text = "";
		this.rubies = [];
		this.kind = void 0;
		this.hadNote = false;
		this.pending = [];
		this.pendingElements = [];
	}
	/**
	* 先頭と末尾の空行を取り除いて、行の並びと対応表を返す
	* （青空文庫のテキスト版の読み取りと同じ扱い）
	*/
	finish() {
		this.endLineIfAny();
		const blank = (l) => !l.kind && l.text.trim() === "";
		let from = 0;
		let to = this.lines.length;
		while (from < to && blank(this.lines[from])) from++;
		while (to > from && blank(this.lines[to - 1])) to--;
		this.map.trim(from, to - from);
		return {
			lines: this.lines.slice(from, to),
			map: this.map
		};
	}
};
// src/adapters/narou.ts
/** 話のページのURL：/{作品のNコード}/{話の番号}/ */
var EPISODE_PATH$1 = /^\/(n\d+[a-z]+)\/(\d+)\/?$/i;
/** リンク先のURLから、話の番号を取り出す */
function episodeIdOf$1(a, ncode) {
	const href = a?.getAttribute("href");
	if (!href) return void 0;
	const m = /\/(n\d+[a-z]+)\/(\d+)\/?(?:[#?].*)?$/i.exec(href);
	return m && m[1].toLowerCase() === ncode ? m[2] : void 0;
}
function narouEpisodeUrl(ncode, episodeId) {
	return `https://ncode.syosetu.com/${ncode}/${episodeId}/`;
}
var narouAdapter = {
	id: "narou",
	storage: "indexeddb",
	match(url) {
		return url.hostname === "ncode.syosetu.com" && EPISODE_PATH$1.test(url.pathname);
	},
	readPage(doc, url) {
		const m = EPISODE_PATH$1.exec(url.pathname);
		const root = doc.querySelector(".p-novel__body .p-novel__text:not(.p-novel__text--preface):not(.p-novel__text--afterword)");
		if (!m || !root) return null;
		const ncode = m[1].toLowerCase();
		const episodeId = String(Number(m[2]));
		const b = new LineBuilder();
		for (const c of Array.from(root.childNodes)) {
			if (c.nodeType === Node.TEXT_NODE && c.data.trim() === "") continue;
			walkNode(c, b);
		}
		const { lines, map } = b.finish();
		const workTitle = Array.from(doc.querySelectorAll(".c-announce a[href]")).find((a) => episodeIdOf$1(a, ncode) === void 0 && new RegExp(`/${ncode}/?$`, "i").test(a.getAttribute("href")))?.textContent?.trim() || doc.title.split(" - ")[0].trim();
		const title = doc.querySelector(".p-novel__title")?.textContent?.trim() ?? "";
		return {
			workKey: `narou:${ncode}`,
			workTitle,
			lines,
			root,
			map,
			episode: {
				workId: ncode,
				episodeId,
				title,
				url: narouEpisodeUrl(ncode, episodeId),
				prevEpisodeId: episodeIdOf$1(doc.querySelector("a.c-pager__item--before"), ncode),
				nextEpisodeId: episodeIdOf$1(doc.querySelector("a.c-pager__item--next"), ncode)
			}
		};
	}
};
// src/core/episodeOrder.ts
/**
* エピソードIDの大小を比べる。IDは18〜19桁で、JavaScriptの普通の数値では正確に表せないので、
* 「桁数 → 文字列」の順に比べる（4.4.3）
*/
function compareEpisodeId(a, b) {
	if (a.length !== b.length) return a.length - b.length;
	return a < b ? -1 : a > b ? 1 : 0;
}
/**
* 保存した話を、話の順に並べる。
* - リンクでつながる話どうしは、そのつながりの順にする（ひとつながりの「列」になる）
* - つながっていない列どうしは、列の先頭のエピソードIDの小さい順に並べる
*/
function orderEpisodes(episodes) {
	const byId = new Map(episodes.map((e) => [e.episodeId, e]));
	const next = /* @__PURE__ */ new Map();
	const prev = /* @__PURE__ */ new Map();
	const link = (a, b) => {
		if (a === b || next.has(a) || prev.has(b)) return;
		next.set(a, b);
		prev.set(b, a);
	};
	const sorted = [...episodes].sort((x, y) => compareEpisodeId(x.episodeId, y.episodeId));
	for (const e of sorted) {
		if (e.prevEpisodeId && byId.has(e.prevEpisodeId)) link(e.prevEpisodeId, e.episodeId);
		if (e.nextEpisodeId && byId.has(e.nextEpisodeId)) link(e.episodeId, e.nextEpisodeId);
	}
	const result = [];
	const done = /* @__PURE__ */ new Set();
	const follow = (start) => {
		for (let id = start; id && !done.has(id); id = next.get(id)) {
			done.add(id);
			result.push(byId.get(id));
		}
	};
	for (const e of sorted) if (!prev.has(e.episodeId)) follow(e.episodeId);
	for (const e of sorted) if (!done.has(e.episodeId)) follow(e.episodeId);
	return result;
}
/**
* 現在の話より前に、保存していない話があるか（4.3）。
* 現在の話から「前のエピソード」のリンクを順にたどり、保存していない話にぶつかれば true、
* 前のリンクのない話（第1話）までたどり着けば false
*/
function hasUnsavedBefore(current, saved) {
	const byId = new Map(saved.map((e) => [e.episodeId, e]));
	const seen = /* @__PURE__ */ new Set([current.episodeId]);
	for (let id = current.prevEpisodeId; id;) {
		if (seen.has(id)) return false;
		seen.add(id);
		const e = byId.get(id);
		if (!e) return true;
		id = e.prevEpisodeId;
	}
	return false;
}
// src/core/toc.ts
/**
* 保存した話から目次を作る。
* - 話の順は、検索と同じ決め方（前後のリンクのつながり → IDの大小。episodeOrder.ts）
* - 先頭の話に「前」のリンクがあれば、それより前に未保存の話がある
* - となり合う2話が前後のリンクでつながっていなければ、その間に未保存の話がある
* - 最後の話に「次」のリンクがあれば、それより後に未保存の話がある
*/
function buildToc(episodes, currentEpisodeId) {
	const ordered = orderEpisodes(episodes);
	const items = [];
	ordered.forEach((e, i) => {
		const before = ordered[i - 1];
		if (!before) {
			if (e.prevEpisodeId) items.push({
				kind: "gap",
				where: "before"
			});
		} else if (before.nextEpisodeId !== e.episodeId && e.prevEpisodeId !== before.episodeId) items.push({
			kind: "gap",
			where: "between"
		});
		items.push({
			kind: "episode",
			episodeId: e.episodeId,
			title: e.title,
			url: e.url,
			current: e.episodeId === currentEpisodeId
		});
	});
	if (ordered[ordered.length - 1]?.nextEpisodeId) items.push({
		kind: "gap",
		where: "after"
	});
	return items;
}
// src/adapters/aozora.ts
/** 作品ページのURL：/cards/{作家番号}/files/{図書カード番号}_{ファイル番号}.html */
var WORK_PATH = /^\/cards\/(\d+)\/files\/(\d+)_\d+\.html$/;
/** 改ページなど、場面の区切りになる注記（青空文庫のテキスト版の読み取りと同じ） */
var PAGEBREAK_NOTE = /［＃改(ページ|丁|段|見開き)］/;
function isHeading(el) {
	return /^H[3-5]$/.test(el.tagName.toUpperCase()) && /midashi/.test(el.className);
}
/** 青空文庫に特有の要素（注記、外字、見出し）の処理 */
var aozoraSpecial = (el, b, walk) => {
	if (el.classList.contains("notes")) {
		if (PAGEBREAK_NOTE.test(el.textContent ?? "")) b.setKind("pagebreak");
		b.noteSeen();
		b.markElement(el);
		return true;
	}
	if (el.tagName.toUpperCase() === "IMG" && el.classList.contains("gaiji")) {
		b.appendChar("※", el);
		return true;
	}
	if (isHeading(el)) {
		b.endLineIfAny();
		b.setKind("heading");
		for (const c of Array.from(el.childNodes)) walk(c);
		b.endLine();
		return true;
	}
	return false;
};
var aozoraAdapter = {
	id: "aozora",
	storage: "none",
	match(url) {
		return url.hostname === "www.aozora.gr.jp" && WORK_PATH.test(url.pathname);
	},
	readPage(doc, url) {
		const m = WORK_PATH.exec(url.pathname);
		const root = doc.querySelector("div.main_text");
		if (!m || !root) return null;
		const b = new LineBuilder();
		for (const c of Array.from(root.childNodes)) walkNode(c, b, aozoraSpecial);
		const { lines, map } = b.finish();
		const title = doc.querySelector(".metadata .title")?.textContent?.trim() || doc.title;
		return {
			workKey: `aozora:${m[1]}:${m[2]}`,
			workTitle: title,
			lines,
			root,
			map
		};
	}
};
// src/adapters/kakuyomu.ts
/** エピソードのページのURL：/works/{作品ID}/episodes/{エピソードID} */
var EPISODE_PATH = /^\/works\/(\d+)\/episodes\/(\d+)\/?$/;
/** リンク先のURLから、エピソードIDを取り出す（末尾の #end などは無視する） */
function episodeIdOf(a) {
	const href = a?.getAttribute("href");
	if (!href) return void 0;
	return /\/episodes\/(\d+)/.exec(href)?.[1];
}
function episodeUrl$1(workId, episodeId) {
	return `https://kakuyomu.jp/works/${workId}/episodes/${episodeId}`;
}
var kakuyomuAdapter = {
	id: "kakuyomu",
	storage: "indexeddb",
	match(url) {
		return url.hostname === "kakuyomu.jp" && EPISODE_PATH.test(url.pathname);
	},
	readPage(doc, url) {
		const m = EPISODE_PATH.exec(url.pathname);
		const root = doc.querySelector(".widget-episodeBody");
		if (!m || !root) return null;
		const workId = m[1];
		const episodeId = m[2];
		const b = new LineBuilder();
		for (const c of Array.from(root.childNodes)) {
			if (c.nodeType === Node.TEXT_NODE && c.data.trim() === "") continue;
			walkNode(c, b);
		}
		const { lines, map } = b.finish();
		const workLink = doc.querySelector("#worksEpisodesEpisodeHeader-breadcrumbs h1 a");
		const workTitle = workLink?.getAttribute("title")?.trim() || workLink?.textContent?.trim() || doc.title;
		const title = doc.querySelector(".widget-episodeTitle")?.textContent?.trim() ?? "";
		return {
			workKey: `kakuyomu:${workId}`,
			workTitle,
			lines,
			root,
			map,
			episode: {
				workId,
				episodeId,
				title,
				url: episodeUrl$1(workId, episodeId),
				prevEpisodeId: episodeIdOf(doc.querySelector("a#contentMain-readPreviousEpisode")),
				nextEpisodeId: episodeIdOf(doc.querySelector("a#contentMain-readNextEpisode"))
			}
		};
	}
};
// src/core/normalize.ts
var DAKUTEN_HALF = "ﾞ";
var HANDAKUTEN_HALF = "ﾟ";
function isFullWidthAlnum(code) {
	return code >= 65296 && code <= 65305 || code >= 65313 && code <= 65338 || code >= 65345 && code <= 65370;
}
function isHalfWidthKana(code) {
	return code >= 65377 && code <= 65439;
}
/**
* 文字列を正規化し、元の文字列との対応表も返す。
* - 全角英数字 → 半角
* - 半角カナ → 全角（ｶﾞ のような濁点付きは1文字にまとめる）
* - 改行は取り除く（会話を結合したブロックでも、行をまたいで検索できるように）
* - 前後の空白を取り除く
*/
function normalizeWithMap(raw) {
	const chars = [];
	const starts = [];
	const ends = [];
	let i = 0;
	while (i < raw.length) {
		const c = raw[i];
		const code = c.charCodeAt(0);
		if (c === "\n" || c === "\r") {
			i++;
			continue;
		}
		if (isFullWidthAlnum(code)) {
			chars.push(String.fromCharCode(code - 65248));
			starts.push(i);
			ends.push(i + 1);
			i++;
			continue;
		}
		if (isHalfWidthKana(code)) {
			const next = raw[i + 1];
			if (next === DAKUTEN_HALF || next === HANDAKUTEN_HALF) {
				const combined = (c + next).normalize("NFKC");
				if (combined.length === 1) {
					chars.push(combined);
					starts.push(i);
					ends.push(i + 2);
					i += 2;
					continue;
				}
			}
			chars.push(c.normalize("NFKC"));
			starts.push(i);
			ends.push(i + 1);
			i++;
			continue;
		}
		chars.push(c);
		starts.push(i);
		ends.push(i + 1);
		i++;
	}
	let from = 0;
	let to = chars.length;
	while (from < to && /\s/.test(chars[from])) from++;
	while (to > from && /\s/.test(chars[to - 1])) to--;
	return {
		text: chars.slice(from, to).join(""),
		starts: starts.slice(from, to),
		ends: ends.slice(from, to)
	};
}
/** 正規化した文字列だけが欲しいとき用 */
function normalize(raw) {
	return normalizeWithMap(raw).text;
}
// src/core/search.ts
/** カタカナ（長音記号 ー を含む。中黒 ・ は名前の区切りなので含めない） */
function isKatakana(c) {
	if (c === void 0) return false;
	const code = c.charCodeAt(0);
	return code >= 12449 && code <= 12538 || code === 12540;
}
function isKatakanaOnly(term) {
	return term.length > 0 && [...term].every((c) => isKatakana(c) || c === "・");
}
/** 検索語として使えるか（1文字の検索語は検索しない） */
function isSearchableTerm(normalizedTerm) {
	return [...normalizedTerm].length >= 2;
}
/** text の中で term が出てくる位置（正規化後の位置）をすべて返す */
function findAll(text, term, katakanaOnly) {
	const found = [];
	let from = 0;
	for (;;) {
		const p = text.indexOf(term, from);
		if (p === -1) break;
		if (!katakanaOnly || !isKatakana(text[p - 1]) && !isKatakana(text[p + term.length])) found.push(p);
		from = p + 1;
	}
	return found;
}
/**
* 1つのブロックの中で、正規化済みの検索語が出てくる場所をすべて返す。
* 本文だけでなく、ルビの読みも探す（7.1）。
*/
function findInBlock(block, normalizedTerm) {
	const katakanaOnly = isKatakanaOnly(normalizedTerm);
	const hits = [];
	for (const p of findAll(block.text, normalizedTerm, katakanaOnly)) {
		const last = p + normalizedTerm.length - 1;
		hits.push({
			blockIndex: block.i,
			start: block.starts[p],
			end: block.ends[last],
			viaReading: false
		});
	}
	for (const r of block.rubies) {
		if (findAll(normalize(r.reading), normalizedTerm, katakanaOnly).length === 0) continue;
		if (hits.some((h) => h.start < r.end && r.start < h.end)) continue;
		hits.push({
			blockIndex: block.i,
			start: r.start,
			end: r.end,
			viaReading: true
		});
	}
	return hits.sort((a, b) => a.start - b.start);
}
/**
* 既読範囲のブロックから検索語を探す。
* limit（タップした位置）を渡すと、それより後ろのブロックは探さない。
* タップしたブロックの中では、タップした位置より前で終わるものだけを返す
* （タップした箇所そのものは結果から除く）。
*/
function searchBlocks(blocks, term, limit) {
	const t = normalize(term);
	if (!isSearchableTerm(t)) return [];
	const lastBlock = limit ? Math.min(limit.blockIndex, blocks.length - 1) : blocks.length - 1;
	const hits = [];
	for (let i = 0; i <= lastBlock; i++) {
		const block = blocks[i];
		if (block.type === "blank" || block.type === "break") continue;
		for (const h of findInBlock(block, t)) {
			if (limit && i === limit.blockIndex && h.end > limit.offset) continue;
			hits.push(h);
		}
	}
	return hits;
}
// src/core/excerpt.ts
var DEFAULT_EXCERPT_OPTIONS = {
	before: 1,
	after: 2,
	maxBlocks: 8,
	maxChars: 400
};
/** 文の後ろに表示する文の数（ルール6：ヒットした文とその後ろ2文） */
var SENTENCES_AFTER_HIT = 2;
/** 文の区切り（。！？」）で分ける。区切りの記号が続く場合（。」など）はまとめて前の文に付ける */
function splitSentences(text) {
	const result = [];
	const re = /[^。！？」]*[。！？」]+/g;
	let pos = 0;
	for (const m of text.matchAll(re)) {
		if (m[0].length === 0) continue;
		result.push({
			from: m.index,
			to: m.index + m[0].length
		});
		pos = m.index + m[0].length;
	}
	if (pos < text.length) result.push({
		from: pos,
		to: text.length
	});
	return result;
}
/** 既読範囲の中で、そのブロックの何文字目まで見せてよいか */
function visibleEnd(blocks, j, limit) {
	const len = blocks[j].rawText.length;
	return limit && j === limit.blockIndex ? Math.min(limit.offset, len) : len;
}
/** 1つのヒットについて、引用の範囲を決める（ルール1〜7） */
function decideRange(blocks, hit, opts = DEFAULT_EXCERPT_OPTIONS, limit) {
	const h = hit.blockIndex;
	const hitBlock = blocks[h];
	const ch = hitBlock.chapterIndex;
	let maxIndex = blocks.length - 1;
	if (limit) maxIndex = limit.offset > 0 ? limit.blockIndex : limit.blockIndex - 1;
	const usable = (j) => j >= 0 && j <= maxIndex && blocks[j].chapterIndex === ch && blocks[j].type !== "break";
	const charsOf = (j) => blocks[j].type === "blank" ? 0 : visibleEnd(blocks, j, limit);
	if (charsOf(h) > opts.maxChars) {
		const end = visibleEnd(blocks, h, limit);
		const sentences = splitSentences(hitBlock.rawText.slice(0, end));
		let idx = sentences.findIndex((s) => s.from <= hit.start && hit.start < s.to);
		if (idx === -1) idx = sentences.length - 1;
		const lastIdx = Math.min(idx + SENTENCES_AFTER_HIT, sentences.length - 1);
		const from = sentences[idx].from;
		const to = sentences[lastIdx].to;
		return {
			chapterIndex: ch,
			first: h,
			last: h,
			cutBefore: from > 0,
			cutAfter: to < hitBlock.rawText.length,
			trim: {
				from,
				to
			}
		};
	}
	let first = h;
	let last = h;
	let count = 1;
	let chars = charsOf(h);
	let cutBefore = false;
	let cutAfter = false;
	/** 空行を飛ばした、範囲のすぐ外側のブロック */
	const outside = (dir) => {
		let j = dir < 0 ? first - 1 : last + 1;
		while (usable(j) && blocks[j].type === "blank") j += dir;
		return j;
	};
	/** 範囲を1ブロック広げる。境界で止まったら "boundary"、上限に達したら "limit" */
	const grow = (dir) => {
		const j = outside(dir);
		if (!usable(j)) return "boundary";
		if (count + 1 > opts.maxBlocks || chars + charsOf(j) > opts.maxChars) {
			if (dir < 0) cutBefore = true;
			else cutAfter = true;
			return "limit";
		}
		if (dir < 0) first = j;
		else last = j;
		count++;
		chars += charsOf(j);
		return "ok";
	};
	const outsideType = (dir) => {
		const j = outside(dir);
		return usable(j) ? blocks[j].type : void 0;
	};
	for (let k = 0; k < opts.before; k++) if (grow(-1) !== "ok") break;
	for (let k = 0; k < opts.after; k++) if (grow(1) !== "ok") break;
	while (blocks[first].type === "dialogue" && outsideType(-1) === "dialogue") if (grow(-1) !== "ok") break;
	while (blocks[last].type === "dialogue" && outsideType(1) === "dialogue") if (grow(1) !== "ok") break;
	if (hitBlock.type === "dialogue") {
		const hasNarrationBefore = () => {
			for (let j = first; j < h; j++) if (blocks[j].type === "narration") return true;
			return false;
		};
		while (!hasNarrationBefore()) if (grow(-1) !== "ok") break;
	}
	if (visibleEnd(blocks, last, limit) < blocks[last].rawText.length) cutAfter = true;
	return {
		chapterIndex: ch,
		first,
		last,
		cutBefore,
		cutAfter
	};
}
/** 空行だけをはさんで隣り合っているか、重なっているか */
function touches(blocks, a, b) {
	if (b.first <= a.last + 1) return true;
	for (let j = a.last + 1; j < b.first; j++) if (blocks[j].type !== "blank") return false;
	return true;
}
/** 近いヒットの統合：同じ章（話）で範囲が重なる、または隣り合うものは1つにまとめる */
function tryMerge(blocks, prev, next, hit) {
	if (prev.chapterIndex !== next.chapterIndex) return false;
	if (!prev.trim && !next.trim) {
		if (!touches(blocks, prev, next)) return false;
		if (next.first < prev.first) {
			prev.first = next.first;
			prev.cutBefore = next.cutBefore;
		}
		if (next.last > prev.last) {
			prev.last = next.last;
			prev.cutAfter = next.cutAfter;
		} else if (next.last === prev.last) prev.cutAfter = prev.cutAfter || next.cutAfter;
		prev.hits.push(hit);
		return true;
	}
	if (prev.trim && next.trim && prev.first === next.first && next.trim.from <= prev.trim.to) {
		if (next.trim.to > prev.trim.to) {
			prev.trim.to = next.trim.to;
			prev.cutAfter = next.cutAfter;
		}
		prev.hits.push(hit);
		return true;
	}
	return false;
}
/**
* 見つかった場所の一覧から、引用するシーンの一覧を作る。
* 近いヒットはまとめ、表示用の行と強調する位置も計算する。
*/
function buildScenes(blocks, hits, term, opts = DEFAULT_EXCERPT_OPTIONS, limit) {
	const scenes = [];
	const sorted = [...hits].sort((a, b) => a.blockIndex - b.blockIndex || a.start - b.start);
	for (const hit of sorted) {
		const range = decideRange(blocks, hit, opts, limit);
		const prev = scenes[scenes.length - 1];
		if (prev && tryMerge(blocks, prev, range, hit)) continue;
		scenes.push({
			...range,
			trim: range.trim ? { ...range.trim } : void 0,
			hits: [hit],
			lines: []
		});
	}
	const t = normalize(term);
	for (const scene of scenes) for (let j = scene.first; j <= scene.last; j++) {
		const block = blocks[j];
		let from = 0;
		let to = visibleEnd(blocks, j, limit);
		if (scene.trim) {
			from = scene.trim.from;
			to = Math.min(to, scene.trim.to);
		}
		const highlights = findInBlock(block, t).filter((h) => h.start >= from && h.end <= to).map((h) => ({
			start: h.start - from,
			end: h.end - from
		}));
		scene.lines.push({
			blockIndex: j,
			type: block.type,
			text: block.rawText.slice(from, to),
			from,
			to,
			highlights
		});
	}
	return scenes;
}
/** 場面転換の記号だけでできた行（7.2の表） */
var BREAK_LINE = /^[\s＊*◇◆○●―－☆★]+$/;
function isBlankText(text) {
	return text.trim() === "";
}
/** 会話の判定。行頭（空白を除く）が「『 なら会話。（ は含めない（4.4.2の決定） */
function isDialogueText(text) {
	const head = text.trimStart()[0];
	return head === "「" || head === "『";
}
/** 「 と 」の差。結合中の行が「で始まる場合（段落をまたぐ台詞の書き方）は、その「を数えない */
function bracketDepth(text, isContinuation) {
	let body = text.trimStart();
	if (isContinuation && body.startsWith("「")) body = body.slice(1);
	let depth = 0;
	for (const c of body) if (c === "「") depth++;
	else if (c === "」") depth--;
	return depth;
}
function splitBlocks(lines) {
	const blocks = [];
	const chapters = [{
		index: 0,
		title: "",
		firstBlock: 0
	}];
	const push = (type, rawText, rubies, lineStart, lineEnd) => {
		const n = normalizeWithMap(rawText);
		blocks.push({
			i: blocks.length,
			type,
			rawText,
			text: n.text,
			starts: n.starts,
			ends: n.ends,
			rubies,
			chapterIndex: chapters.length - 1,
			lineStart,
			lineEnd
		});
	};
	let blankStart = -1;
	let blankCount = 0;
	const flushBlanks = () => {
		if (blankCount === 1) push("blank", "", [], blankStart, blankStart);
		else if (blankCount >= 2) push("break", "", [], blankStart, blankStart + blankCount - 1);
		blankCount = 0;
	};
	let n = 0;
	while (n < lines.length) {
		const line = lines[n];
		if (line.kind === "heading") {
			flushBlanks();
			const title = line.text.trim();
			const current = chapters[chapters.length - 1];
			if (blocks.length === current.firstBlock) current.title = title;
			else chapters.push({
				index: chapters.length,
				title,
				firstBlock: blocks.length
			});
			push("break", line.text, line.rubies, n, n);
			n++;
			continue;
		}
		if (line.kind === "pagebreak") {
			flushBlanks();
			push("break", line.text, line.rubies, n, n);
			n++;
			continue;
		}
		if (isBlankText(line.text)) {
			if (blankCount === 0) blankStart = n;
			blankCount++;
			n++;
			continue;
		}
		flushBlanks();
		if (BREAK_LINE.test(line.text)) {
			push("break", line.text, line.rubies, n, n);
			n++;
			continue;
		}
		if (isDialogueText(line.text)) {
			let raw = line.text;
			const rubies = [...line.rubies];
			let depth = line.text.trimStart().startsWith("「") ? bracketDepth(line.text, false) : 0;
			let last = n;
			while (depth > 0 && last - n + 1 < 10) {
				const next = lines[last + 1];
				if (!next || next.kind || isBlankText(next.text)) break;
				const offset = raw.length + 1;
				raw += "\n" + next.text;
				for (const r of next.rubies) rubies.push({
					start: r.start + offset,
					end: r.end + offset,
					reading: r.reading
				});
				depth += bracketDepth(next.text, true);
				last++;
			}
			push("dialogue", raw, rubies, n, last);
			n = last + 1;
			continue;
		}
		push("narration", line.text, line.rubies, n, n);
		n++;
	}
	flushBlanks();
	return {
		blocks,
		chapters
	};
}
/** 行（splitBlocks に渡した lines）の番号から、その行を含むブロックの番号を探す（見つからなければ -1） */
function blockIndexOfLine(blocks, lineNo) {
	for (const b of blocks) {
		if (b.lineStart <= lineNo && lineNo <= b.lineEnd) return b.i;
		if (b.lineStart > lineNo) return b.i;
	}
	return -1;
}
/**
* 行の中の位置（行の番号と、その行の文字列の中の位置）を、ブロックの中の位置に直す。
* 結合した会話のブロックでは、行と行の間に改行（\n）が1文字入っていることに注意する。
* 行がどのブロックにも入っていない場合は null。
*/
function toBlockPosition(blocks, lines, lineNo, offsetInLine) {
	const bi = blockIndexOfLine(blocks, lineNo);
	if (bi === -1) return null;
	const b = blocks[bi];
	if (lineNo < b.lineStart) return {
		blockIndex: bi,
		offset: 0
	};
	if (b.type === "blank" || b.type === "break") return {
		blockIndex: bi,
		offset: 0
	};
	let offset = 0;
	for (let k = b.lineStart; k < lineNo; k++) offset += lines[k].text.length + 1;
	offset += Math.min(offsetInLine, lines[lineNo].text.length);
	return {
		blockIndex: bi,
		offset: Math.min(offset, b.rawText.length)
	};
}
/** toBlockPosition の逆。ブロックの中の位置から、行の番号とその行の中の位置を求める */
function toLinePosition(blocks, lines, pos) {
	const b = blocks[pos.blockIndex];
	if (!b) return null;
	let rest = pos.offset;
	for (let k = b.lineStart; k <= b.lineEnd; k++) {
		const len = lines[k]?.text.length ?? 0;
		if (rest <= len || k === b.lineEnd) return {
			line: k,
			offset: Math.min(rest, len)
		};
		rest -= len + 1;
	}
	return {
		line: b.lineStart,
		offset: 0
	};
}
// src/core/candidates.ts
/** 候補の長さ（文字数）の範囲 */
var MIN_LEN = 2;
var MAX_LEN = 10;
/** 漢字の前後に付けるひらがなの最大の文字数 */
var MAX_KANA_AROUND = 3;
/**
* 名前の切れ目とみなすひらがな（助詞など）。
* 「下人は」「老婆の」のように、名前のすぐ後ろに来ることが多い文字。
*/
var PARTICLES = /* @__PURE__ */ new Set([..."はがをにのでとへも"]);
function classOf(c) {
	if (c === void 0) return "other";
	const code = c.codePointAt(0);
	if (code >= 12449 && code <= 12540 || code >= 65382 && code <= 65439) return "katakana";
	if (code >= 12353 && code <= 12446) return "hiragana";
	if (/[\p{Script=Han}々〆〇ヶヵ仝※]/u.test(c)) return "kanji";
	if (/[A-Za-zＡ-Ｚａ-ｚ]/.test(c)) return "latin";
	return "other";
}
/** 文字列を1文字ずつ（サロゲートペアも1文字として）に分け、rawText の中の位置を付ける */
function charsOf(text) {
	const result = [];
	let at = 0;
	for (const c of text) {
		result.push({
			c,
			at
		});
		at += c.length;
	}
	return result;
}
/**
* タップした文字を決める。
* タップの位置は「文字と文字の間」で返ってくることが多く、文字の右半分をタップすると
* 1つ後ろの位置になる。そのため、位置の後ろの文字と前の文字の両方を見て、
* 名前らしい文字（カタカナ、漢字、英字）を優先する。
*/
function pickTapped(chars, offset) {
	let after = chars.findIndex((x) => x.at >= offset);
	if (after === -1) after = chars.length;
	if (after > 0 && chars[after - 1].at + chars[after - 1].c.length > offset) after--;
	const order = [after, after - 1].filter((k) => k >= 0 && k < chars.length);
	for (const k of order) {
		const cls = classOf(chars[k].c);
		if (cls === "katakana" || cls === "kanji" || cls === "latin") return k;
	}
	for (const k of order) if (classOf(chars[k].c) === "hiragana") return k;
	return -1;
}
/** k を含み、条件を満たす文字が続く範囲 [from, to)（文字の番号） */
function runAround(chars, k, ok) {
	let from = k;
	let to = k + 1;
	while (from > 0 && ok(chars[from - 1].c)) from--;
	while (to < chars.length && ok(chars[to].c)) to++;
	return [from, to];
}
/**
* タップした位置から、検索語の候補を作る（8章）。
* 最初の候補を検索語にし、残りは結果パネルのチップに並べる。
* @param text   ブロックの表示用の文字列（rawText）
* @param offset タップした位置（rawText の中の位置）
* @param rubies そのブロックのルビ。タップした文字にルビがあれば、読みも候補に加える
*/
function extractTerms(text, offset, rubies = []) {
	const chars = charsOf(text);
	const result = [];
	const add = (from, to) => {
		const len = to - from;
		if (len < MIN_LEN || len > MAX_LEN) return;
		const start = chars[from].at;
		const last = chars[to - 1];
		const end = last.at + last.c.length;
		const term = text.slice(start, end);
		if (result.some((r) => r.term === term)) return;
		result.push({
			term,
			start,
			end
		});
	};
	const k = pickTapped(chars, offset);
	if (k !== -1) {
		const cls = classOf(chars[k].c);
		if (cls === "katakana") {
			let [from, to] = runAround(chars, k, (c) => classOf(c) === "katakana");
			while (from < to && chars[from].c === "・") from++;
			while (to > from && chars[to - 1].c === "・") to--;
			add(from, to);
			const parts = [];
			let s = from;
			for (let j = from; j <= to; j++) if (j === to || chars[j].c === "・") {
				if (j > s) parts.push([s, j]);
				s = j + 1;
			}
			if (parts.length > 1) {
				parts.sort((a, b) => Number(!(a[0] <= k && k < a[1])) - Number(!(b[0] <= k && k < b[1])));
				for (const [a, b] of parts) add(a, b);
			}
		} else if (cls === "kanji") {
			const [from, to] = runAround(chars, k, (c) => classOf(c) === "kanji");
			add(from, to);
			let after = to;
			while (after < chars.length && after - to < MAX_KANA_AROUND && classOf(chars[after].c) === "hiragana" && !PARTICLES.has(chars[after].c)) after++;
			if (after > to) add(from, after);
			let before = from;
			while (before > 0 && from - before < MAX_KANA_AROUND && classOf(chars[before - 1].c) === "hiragana" && !PARTICLES.has(chars[before - 1].c)) before--;
			if (before < from) add(before, to);
		} else if (cls === "latin") {
			const [from, to] = runAround(chars, k, (c) => classOf(c) === "latin");
			add(from, to);
		} else if (cls === "hiragana") {
			const ok = (c) => classOf(c) === "hiragana" && !PARTICLES.has(c);
			let from = k;
			let to = k + 1;
			while (from > 0 && k - from < 5 && ok(chars[from - 1].c)) from--;
			while (to < chars.length && to - k < 6 && ok(chars[to].c)) to++;
			add(from, to);
		}
	}
	const tapAt = k === -1 ? offset : chars[k].at;
	for (const r of rubies) if (r.start <= tapAt && tapAt < r.end && [...r.reading].length >= MIN_LEN) {
		if (!result.some((x) => x.term === r.reading)) result.push({
			term: r.reading,
			start: r.start,
			end: r.end
		});
	}
	return result;
}
/** 敬称の前の語、呼びかけの長さ（文字数） */
var NAME_MIN = 2;
var NAME_MAX = 6;
/** 辞書の語の長さ（8章の候補と同じ） */
var TERM_MAX = 10;
/** 敬称（8章）。ひらがなのものと漢字のもの */
var KANA_HONORIFICS = [
	"ちゃん",
	"さん",
	"さま",
	"くん"
];
var KANJI_HONORIFICS = [
	"先生",
	"隊長",
	"様",
	"殿",
	"君",
	"卿",
	"王",
	"姫",
	"氏",
	"嬢",
	"坊"
];
/** よく使われる普通名詞など、名前ではない語（小さな除外リスト。8章） */
var COMMON_WORDS = /* @__PURE__ */ new Set([
	"自分",
	"先生",
	"今日",
	"明日",
	"昨日",
	"二人",
	"一人",
	"三人",
	"本当",
	"一緒",
	"人間",
	"時間",
	"世界",
	"少年",
	"少女",
	"皆様",
	"馬鹿",
	"畜生",
	"失礼",
	"大丈夫",
	"仕方",
	"何故",
	"今度",
	"本日",
	"伯父",
	"叔父",
	"伯母",
	"叔母",
	"小父",
	"小母",
	"祖父",
	"祖母",
	"兄貴",
	"姉貴",
	"親父",
	"旦那",
	"主人",
	"貴方",
	"貴様",
	"御免",
	"此処",
	"其処",
	"彼処",
	"何処",
	"我々",
	"私達",
	"僕達",
	"俺達"
]);
var isNameChar = (c) => {
	const k = classOf(c);
	return k === "kanji" || k === "katakana" || k === "latin";
};
function acceptable(term) {
	const chars = [...term];
	if (chars.length < NAME_MIN) return false;
	if (COMMON_WORDS.has(term)) return false;
	if (chars.every((c) => classOf(c) === "hiragana")) return false;
	if (chars.every((c) => c === "ー" || c === "・")) return false;
	if (term.includes("※")) return false;
	return true;
}
/** 漢字の敬称で終わっていれば、敬称を除いた部分を返す */
function stripKanjiHonorific(word) {
	for (const h of KANJI_HONORIFICS) if (word.endsWith(h) && [...word].length - [...h].length >= NAME_MIN) return word.slice(0, -h.length);
	return null;
}
/** 既読範囲（タップした位置より前のブロック）の本文から、作品全体の辞書を作る */
function buildDictionary(blocks) {
	const dict = /* @__PURE__ */ new Map();
	const add = (kind, term, block, end, maxLen = TERM_MAX) => {
		if (!acceptable(term) || [...term].length > maxLen) return;
		let e = dict.get(term);
		if (!e) dict.set(term, e = {
			counted: [],
			named: []
		});
		e[kind].push({
			block,
			end
		});
	};
	for (const b of blocks) {
		if (b.type !== "narration" && b.type !== "dialogue") continue;
		const text = b.rawText;
		const chars = charsOf(text);
		const endOf = (k) => chars[k - 1].at + chars[k - 1].c.length;
		for (let i = 0; i < chars.length;) {
			const cls = classOf(chars[i].c);
			if (cls !== "katakana" && cls !== "kanji") {
				i++;
				continue;
			}
			let j = i + 1;
			while (j < chars.length && classOf(chars[j].c) === cls) j++;
			if (cls === "katakana") {
				let from = i;
				let to = j;
				while (from < to && chars[from].c === "・") from++;
				while (to > from && chars[to - 1].c === "・") to--;
				if (to > from) {
					const run = text.slice(chars[from].at, endOf(to));
					add("counted", run, b.i, endOf(to));
					if (run.includes("・")) {
						let s = from;
						for (let k = from; k <= to; k++) if (k === to || chars[k].c === "・") {
							if (k > s) add("counted", text.slice(chars[s].at, endOf(k)), b.i, endOf(k));
							s = k + 1;
						}
					}
				}
			} else {
				const run = text.slice(chars[i].at, endOf(j));
				const stripped = stripKanjiHonorific(run);
				if (stripped !== null) add("counted", stripped, b.i, chars[i].at + stripped.length, NAME_MAX);
				else add("counted", run, b.i, endOf(j), NAME_MAX);
			}
			i = j;
		}
		for (let k = 0; k < chars.length; k++) {
			const p = chars[k].at;
			if (!(KANA_HONORIFICS.find((x) => text.startsWith(x, p)) ?? KANJI_HONORIFICS.find((x) => text.startsWith(x, p) && !isKanjiAt(text, p + x.length)))) continue;
			let from = k;
			while (from > 0 && isNameChar(chars[from - 1].c)) from--;
			if (from < k) add("named", text.slice(chars[from].at, chars[k].at), b.i, chars[k].at, NAME_MAX);
		}
		const head = /^\s*「([^「」、。！？!?…\s]{2,8})[、！!]/.exec(text);
		if (b.type === "dialogue" && head) {
			let name = head[1];
			if (classOf([...name].at(-1)) !== "hiragana" || [...name].every((c) => classOf(c) === "hiragana")) {
				for (const x of [...KANA_HONORIFICS, ...KANJI_HONORIFICS]) if (name.endsWith(x) && [...name].length - [...x].length >= NAME_MIN) {
					name = name.slice(0, -x.length);
					break;
				}
				const start = head[0].indexOf("「") + 1;
				add("named", name, b.i, start + name.length, NAME_MAX);
			}
		}
	}
	return dict;
}
function isKanjiAt(text, at) {
	const c = String.fromCodePoint(text.codePointAt(at) ?? 0);
	return at < text.length && classOf(c) === "kanji";
}
var before = (o, limit) => o.block < limit.blockIndex || o.block === limit.blockIndex && o.end <= limit.offset;
/** term が、既読範囲（limit より前）で辞書に入る条件を満たすか */
function inReadRange(dict, term, limit) {
	const e = dict.get(term);
	if (!e) return false;
	if (e.named.some((o) => before(o, limit))) return true;
	let n = 0;
	for (const o of e.counted) if (before(o, limit) && ++n >= 3) return true;
	return false;
}
/**
* 候補辞書との最長一致（8章）：タップした文字を含み、既読範囲の辞書に入っている語のうち、最も長いもの
* @param text   ブロックの表示用の文字列（rawText）
* @param offset タップした位置
* @param limit  既読範囲の終わり
*/
function longestDictionaryMatch(dict, text, offset, limit) {
	const chars = charsOf(text);
	const k = pickTapped(chars, offset);
	if (k === -1) return void 0;
	let best;
	for (let from = Math.max(0, k - TERM_MAX + 1); from <= k; from++) for (let to = Math.min(chars.length, from + TERM_MAX); to > k; to--) {
		if (best && to - from <= [...best.term].length) break;
		if (to - from < NAME_MIN) break;
		const start = chars[from].at;
		const end = chars[to - 1].at + chars[to - 1].c.length;
		const term = text.slice(start, end);
		if (inReadRange(dict, term, limit)) {
			best = {
				term,
				start,
				end
			};
			break;
		}
	}
	return best;
}
// src/core/scenes.ts
/** buildScenes の結果（本文の順に並んでいる）から、表示するシーンを選ぶ */
function selectScenes(scenes) {
	const first = scenes[0];
	const last = scenes[scenes.length - 1];
	const others = [];
	for (const s of scenes.slice(1, -1)) {
		const g = others[others.length - 1];
		if (g && g.chapterIndex === s.chapterIndex) g.scenes.push(s);
		else others.push({
			chapterIndex: s.chapterIndex,
			scenes: [s]
		});
	}
	return {
		first,
		recent: last !== first ? last : void 0,
		others,
		total: scenes.length
	};
}
// src/lookup.ts
/** 1ページに全文が入っている作品（青空文庫） */
function buildWork(title, lines) {
	const { blocks, chapters } = splitBlocks(lines);
	return {
		title,
		lines,
		blocks,
		chapters,
		parts: [{
			title: "",
			lineStart: 0,
			lineCount: lines.length,
			current: true
		}]
	};
}
/**
* 話の順に並べた話をつないで、1つの作品にする（カクヨム）。
* 各話の前に、話のタイトルを見出しの行として入れる。
* こうすると、話の切れ目が章の切れ目になり、引用が話をまたがない（10章のルール2）
*/
function composeWork(title, episodes) {
	const lines = [];
	const parts = [];
	for (const ep of episodes) {
		lines.push({
			text: ep.title,
			rubies: [],
			kind: "heading"
		});
		parts.push({
			title: ep.title,
			url: ep.url,
			lineStart: lines.length,
			lineCount: ep.lines.length,
			current: ep.current
		});
		lines.push(...ep.lines);
	}
	const { blocks, chapters } = splitBlocks(lines);
	return {
		title,
		lines,
		blocks,
		chapters,
		parts
	};
}
/** 今表示しているページの部分 */
function currentPart(work) {
	return work.parts.find((p) => p.current);
}
/** 作品全体の行の番号から、その行が入っている部分を探す */
function partOfLine(work, line) {
	return work.parts.find((p) => p.lineStart <= line && line < p.lineStart + p.lineCount);
}
/** 作品ごとの候補辞書（最初に使うときに1回だけ作る） */
var dictionaries = /* @__PURE__ */ new WeakMap();
function dictionaryOf(work) {
	let d = dictionaries.get(work);
	if (!d) dictionaries.set(work, d = buildDictionary(work.blocks));
	return d;
}
/** 行の中の位置（タップした場所。行の番号は作品全体のもの）から、タップの情報を作る。本文でない場所なら null */
function tapAt(work, line, offsetInLine) {
	const position = toBlockPosition(work.blocks, work.lines, line, offsetInLine);
	if (!position) return null;
	const block = work.blocks[position.blockIndex];
	if (block.type === "blank" || block.type === "break") return null;
	const candidates = extractTerms(block.rawText, position.offset, block.rubies);
	let start = Math.min(position.offset, ...candidates.map((c) => c.start));
	const found = longestDictionaryMatch(dictionaryOf(work), block.rawText, position.offset, {
		blockIndex: position.blockIndex,
		offset: start
	});
	if (found) {
		const rest = candidates.filter((c) => c.term !== found.term);
		let at = 0;
		while (at < rest.length && isKatakanaOnly(rest[at].term)) at++;
		rest.splice(at, 0, found);
		candidates.splice(0, candidates.length, ...rest);
		start = Math.min(start, found.start);
	}
	return {
		position,
		candidates,
		limit: {
			blockIndex: position.blockIndex,
			offset: start
		}
	};
}
/** 既読範囲（limit より前）から term を探して、表示するシーンを選ぶ */
function lookup(work, term, limit, opts = DEFAULT_EXCERPT_OPTIONS) {
	if (!isSearchableTerm(normalize(term))) return {
		term,
		hitCount: 0,
		others: [],
		total: 0
	};
	const hits = searchBlocks(work.blocks, term, limit);
	const scenes = buildScenes(work.blocks, hits, term, opts, limit);
	return {
		term,
		hitCount: hits.length,
		...selectScenes(scenes)
	};
}
/** ブロックの中の位置を、行の中の位置（行の番号は作品全体のもの）に直す（「この場所へ」に使う） */
function linePointOf(work, pos) {
	return toLinePosition(work.blocks, work.lines, pos);
}
// src/library.ts
function workRecordOf(page, now) {
	return {
		key: page.workKey,
		site: page.workKey.split(":")[0],
		workId: page.episode.workId,
		title: page.workTitle,
		lastOpenedAt: now
	};
}
function episodeRecordOf(page, now) {
	const e = page.episode;
	return {
		key: `${page.workKey}:${e.episodeId}`,
		workKey: page.workKey,
		episodeId: e.episodeId,
		title: e.title,
		url: e.url,
		...e.prevEpisodeId ? { prevEpisodeId: e.prevEpisodeId } : {},
		...e.nextEpisodeId ? { nextEpisodeId: e.nextEpisodeId } : {},
		savedAt: now,
		lines: page.lines
	};
}
/** 開いた話を保存する（6.1の4）。失敗しても、表示中の話だけで動けるようにする */
async function saveEpisode(store, page, now = Date.now()) {
	try {
		await store.putEpisode(workRecordOf(page, now), episodeRecordOf(page, now));
		return true;
	} catch (e) {
		console.warn("[novel-lookup] 話を保存できませんでした", e);
		return false;
	}
}
/**
* 保存した話から、検索に使う作品を作る。
* 既読範囲（2章の方針1）は「現在の話より前の話」と「現在の話」なので、
* 話の順で現在の話より後ろにある話（先に読んだ話を開き直した場合など）は入れない
*/
function composeLibrary(page, saved) {
	const current = episodeRecordOf(page, 0);
	const episodes = [...saved.filter((e) => e.episodeId !== current.episodeId), current];
	const ordered = orderEpisodes(episodes);
	const upTo = ordered.findIndex((e) => e.episodeId === current.episodeId);
	const readRange = ordered.slice(0, upTo + 1);
	return {
		work: composeWork(page.workTitle, readRange.map((e) => ({
			title: e.title,
			url: e.url,
			lines: e.lines,
			current: e.episodeId === current.episodeId
		}))),
		searchedCount: readRange.length,
		hasUnsaved: hasUnsavedBefore(current, episodes)
	};
}
/** 保存した話を読み出して、検索に使う作品を作る。読み出せないときは、表示中の話だけにする */
async function loadLibrary(store, page) {
	let saved = [];
	try {
		saved = await store.episodesOf(page.workKey);
	} catch (e) {
		console.warn("[novel-lookup] 保存した話を読み出せませんでした", e);
	}
	return composeLibrary(page, saved);
}
/** 1日のミリ秒 */
var DAY_MS = 864e5;
/**
* 自動削除（5.4）：設定した日数のあいだ開いていない作品のデータを削除する。
* ページを開いたときに、開いた話を保存する前に行う。表示中の作品は削除しない
*/
async function autoDelete(store, keepWorkKey, now = Date.now()) {
	try {
		const { autoDeleteDays } = await store.getSettings();
		if (!autoDeleteDays) return [];
		return await store.deleteUnusedSince(now - autoDeleteDays * DAY_MS, keepWorkKey);
	} catch (e) {
		console.warn("[novel-lookup] 自動削除に失敗しました", e);
		return [];
	}
}
// src/store/types.ts
var DEFAULT_SETTINGS = {
	before: 1,
	after: 2,
	autoDeleteDays: 0
};
/** 引用の範囲で選べるブロック数 */
var EXCERPT_BLOCK_CHOICES = [
	0,
	1,
	2,
	3,
	4,
	5
];
/** 保存する内容の大きさの目安（UTF-8 にしたときのバイト数） */
function sizeOf(value) {
	return new TextEncoder().encode(JSON.stringify(value)).length;
}
/** 読み出した設定を確かめ、おかしな値は初期値にする */
function sanitizeSettings(raw) {
	const n = (v, d) => typeof v === "number" && EXCERPT_BLOCK_CHOICES.includes(v) ? v : d;
	const days = raw?.autoDeleteDays;
	return {
		before: n(raw?.before, DEFAULT_SETTINGS.before),
		after: n(raw?.after, DEFAULT_SETTINGS.after),
		autoDeleteDays: days === 30 || days === 90 ? days : 0
	};
}
// src/store/memory.ts
var MemoryStore = class {
	works = /* @__PURE__ */ new Map();
	episodes = /* @__PURE__ */ new Map();
	settings = { ...DEFAULT_SETTINGS };
	async putEpisode(work, episode) {
		this.works.set(work.key, structuredClone(work));
		this.episodes.set(episode.key, structuredClone(episode));
	}
	async episodesOf(workKey) {
		return [...this.episodes.values()].filter((e) => e.workKey === workKey).map((e) => structuredClone(e));
	}
	async listWorks() {
		return [...this.works.values()].map((w) => structuredClone(w));
	}
	async usage(workKey) {
		const works = [...this.works.values()].filter((w) => !workKey || w.key === workKey);
		const eps = [...this.episodes.values()].filter((e) => !workKey || e.workKey === workKey);
		return {
			works: works.length,
			episodes: eps.length,
			bytes: works.reduce((a, w) => a + sizeOf(w), 0) + eps.reduce((a, e) => a + sizeOf(e), 0)
		};
	}
	async deleteWork(workKey) {
		this.works.delete(workKey);
		for (const [k, e] of this.episodes) if (e.workKey === workKey) this.episodes.delete(k);
	}
	async deleteAll() {
		this.works.clear();
		this.episodes.clear();
	}
	async deleteUnusedSince(cutoff, keep) {
		const old = [...this.works.values()].filter((w) => w.lastOpenedAt < cutoff && w.key !== keep).map((w) => w.key);
		for (const k of old) await this.deleteWork(k);
		return old;
	}
	async getSettings() {
		return { ...this.settings };
	}
	async putSettings(settings) {
		this.settings = { ...settings };
	}
};
// src/store/db.ts
var DB_NAME$1 = "novel-lookup";
var DB_VERSION = 1;
var SETTINGS_KEY = "settings";
/** IndexedDB の要求（成功か失敗）を Promise にする */
function done$1(req) {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}
/** 書き込みのまとまり（トランザクション）が終わるのを待つ */
function committed(tx) {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
		tx.onabort = () => reject(tx.error ?? /* @__PURE__ */ new Error("IndexedDB の書き込みが中止されました"));
	});
}
function openDb(idb) {
	return new Promise((resolve, reject) => {
		const req = idb.open(DB_NAME$1, DB_VERSION);
		req.onupgradeneeded = () => {
			const db = req.result;
			db.createObjectStore("works", { keyPath: "key" });
			db.createObjectStore("episodes", { keyPath: "key" }).createIndex("workKey", "workKey");
			db.createObjectStore("settings", { keyPath: "key" });
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
		req.onblocked = () => reject(/* @__PURE__ */ new Error("IndexedDB を開けませんでした（ほかのタブが使用中）"));
	});
}
var IdbStore = class {
	db;
	constructor(db) {
		this.db = db;
		db.onversionchange = () => db.close();
	}
	async putEpisode(work, episode) {
		const tx = this.db.transaction(["works", "episodes"], "readwrite");
		tx.objectStore("works").put(work);
		tx.objectStore("episodes").put(episode);
		await committed(tx);
	}
	async episodesOf(workKey) {
		return done$1(this.db.transaction("episodes", "readonly").objectStore("episodes").index("workKey").getAll(workKey));
	}
	async listWorks() {
		return done$1(this.db.transaction("works", "readonly").objectStore("works").getAll());
	}
	async usage(workKey) {
		const tx = this.db.transaction(["works", "episodes"], "readonly");
		const worksReq = workKey ? tx.objectStore("works").getAll(workKey) : tx.objectStore("works").getAll();
		const epsReq = workKey ? tx.objectStore("episodes").index("workKey").getAll(workKey) : tx.objectStore("episodes").getAll();
		const [works, eps] = await Promise.all([done$1(worksReq), done$1(epsReq)]);
		return {
			works: works.length,
			episodes: eps.length,
			bytes: works.reduce((a, w) => a + sizeOf(w), 0) + eps.reduce((a, e) => a + sizeOf(e), 0)
		};
	}
	async deleteWork(workKey) {
		const tx = this.db.transaction(["works", "episodes"], "readwrite");
		tx.objectStore("works").delete(workKey);
		const req = tx.objectStore("episodes").index("workKey").openKeyCursor(workKey);
		req.onsuccess = () => {
			const cursor = req.result;
			if (!cursor) return;
			tx.objectStore("episodes").delete(cursor.primaryKey);
			cursor.continue();
		};
		await committed(tx);
	}
	async deleteAll() {
		const tx = this.db.transaction(["works", "episodes"], "readwrite");
		tx.objectStore("works").clear();
		tx.objectStore("episodes").clear();
		await committed(tx);
	}
	async deleteUnusedSince(cutoff, keep) {
		const old = (await done$1(this.db.transaction("works", "readonly").objectStore("works").getAll())).filter((w) => w.lastOpenedAt < cutoff && w.key !== keep).map((w) => w.key);
		for (const k of old) await this.deleteWork(k);
		return old;
	}
	async getSettings() {
		return sanitizeSettings(await done$1(this.db.transaction("settings", "readonly").objectStore("settings").get(SETTINGS_KEY)));
	}
	async putSettings(settings) {
		const tx = this.db.transaction("settings", "readwrite");
		tx.objectStore("settings").put({
			key: SETTINGS_KEY,
			...settings
		});
		await committed(tx);
	}
};
/** IndexedDB を開く。使えない環境（プライベートブラウズの一部など）では、メモリに置く */
async function openStore(idb) {
	if (!idb) return new MemoryStore();
	try {
		return new IdbStore(await openDb(idb));
	} catch (e) {
		console.warn("[novel-lookup] IndexedDB が使えないため、保存せずに動かします", e);
		return new MemoryStore();
	}
}
// src/ui/button.ts
var LookupButton = class {
	el;
	constructor(parent, onClick) {
		const doc = parent.ownerDocument;
		this.el = doc.createElement("button");
		this.el.className = "btn";
		this.el.type = "button";
		this.el.textContent = "🔍";
		this.el.title = "名前を調べる（タップして調べるモードにする）";
		this.el.setAttribute("aria-label", "名前を調べる");
		this.el.addEventListener("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			onClick();
		});
		parent.append(this.el);
	}
	setActive(on) {
		this.el.classList.toggle("active", on);
		this.el.setAttribute("aria-pressed", String(on));
		this.el.title = on ? "調べるモード：本文の名前をタップしてください（もう一度押すと終了）" : "名前を調べる（タップして調べるモードにする）";
	}
	setHidden(hidden) {
		this.el.hidden = hidden;
	}
	/** エラーが起きたことを表示する（12章：サイトの表示は壊さず、ボタンに出すだけ） */
	setError(message) {
		this.el.classList.add("error");
		this.el.textContent = "!";
		this.el.title = `エラーが起きました：${message}`;
	}
};
// src/ui/caret.ts
/** 画面上の座標（x, y）にある文字の位置を返す。取れなければ null */
function caretFromPoint(doc, x, y) {
	const d = doc;
	if (typeof d.caretPositionFromPoint === "function") {
		const p = d.caretPositionFromPoint(x, y);
		if (p) return {
			node: p.offsetNode,
			offset: p.offset
		};
	}
	if (typeof d.caretRangeFromPoint === "function") {
		const r = d.caretRangeFromPoint(x, y);
		if (r) return {
			node: r.startContainer,
			offset: r.startOffset
		};
	}
	return null;
}
// src/ui/settings.ts
/** 容量の表示（例：約12KB、約1.5MB） */
function formatBytes(bytes) {
	if (bytes === 0) return "0KB";
	if (bytes < 1048576) return `約${Math.max(1, Math.round(bytes / 1024))}KB`;
	return `約${(bytes / 1024 / 1024).toFixed(1)}MB`;
}
var AUTO_DELETE_LABELS = [
	[0, "オフ"],
	[30, "30日"],
	[90, "90日"]
];
/** 設定の画面の中身を作る */
function renderSettings(make, m, h) {
	const parts = [];
	const head = make("div", "head");
	const back = make("button", "back", "← 戻る");
	back.type = "button";
	back.addEventListener("click", () => h.onBack());
	head.append(back, make("div", "term", "設定"));
	const close = make("button", "close", "✕");
	close.type = "button";
	close.setAttribute("aria-label", "閉じる");
	close.addEventListener("click", () => h.onClose());
	head.append(close);
	parts.push(head);
	parts.push(make("h3", void 0, "引用の範囲"));
	const range = make("div", "setting-row");
	const select = (label, value, onChange) => {
		const wrap = make("label", "setting");
		wrap.append(make("span", void 0, label));
		const s = make("select");
		for (const n of EXCERPT_BLOCK_CHOICES) {
			const o = make("option", void 0, String(n));
			o.value = String(n);
			s.append(o);
		}
		s.value = String(value);
		s.addEventListener("change", () => onChange(Number(s.value)));
		wrap.append(s);
		return wrap;
	};
	range.append(select("前のブロック数", m.settings.before, (v) => h.onChange({
		...m.settings,
		before: v
	})), select("後ろのブロック数", m.settings.after, (v) => h.onChange({
		...m.settings,
		after: v
	})));
	parts.push(range);
	parts.push(make("p", "hint", "名前の出てきた段落の前後に、何段落ずつ表示するか（空行は数えません）"));
	if (!m.storage) {
		parts.push(make("h3", void 0, "保存データ"));
		parts.push(make("p", "hint", "このサイト（青空文庫）では、本文を保存しません。"));
	} else {
		const st = m.storage;
		parts.push(make("h3", void 0, "保存データ"));
		const row = (label, usage, button, target, disabled) => {
			const r = make("div", "storage-row");
			r.append(make("span", "storage-label", label), make("span", "storage-usage", usage));
			const b = make("button", "danger", button);
			b.type = "button";
			b.disabled = disabled;
			b.dataset.target = target;
			b.addEventListener("click", () => h.onConfirm(target));
			r.append(b);
			return r;
		};
		parts.push(row("この作品", `${st.work.episodes}話（${formatBytes(st.work.bytes)}）`, "この作品のデータを削除", "work", st.work.episodes === 0), row("すべての作品", `${st.all.works}作品（${formatBytes(st.all.bytes)}）`, "すべて削除", "all", st.all.works === 0));
		if (m.confirming) {
			const c = make("div", "confirm");
			c.append(make("p", void 0, m.confirming === "work" ? "この作品の保存データを削除します。よろしいですか？" : "すべての作品の保存データを削除します。よろしいですか？"));
			const yes = make("button", "danger", "削除する");
			yes.type = "button";
			const target = m.confirming;
			yes.addEventListener("click", () => h.onDelete(target));
			const no = make("button", void 0, "やめる");
			no.type = "button";
			no.addEventListener("click", () => h.onConfirm(void 0));
			c.append(yes, no);
			parts.push(c);
		}
		if (m.message) parts.push(make("p", "message", m.message));
		const auto = make("label", "setting");
		auto.append(make("span", void 0, "自動削除"));
		const s = make("select");
		for (const [days, label] of AUTO_DELETE_LABELS) {
			const o = make("option", void 0, label);
			o.value = String(days);
			s.append(o);
		}
		s.value = String(m.settings.autoDeleteDays);
		s.addEventListener("change", () => h.onChange({
			...m.settings,
			autoDeleteDays: Number(s.value)
		}));
		auto.append(s);
		parts.push(auto);
		parts.push(make("p", "hint", "指定した日数のあいだ開いていない作品のデータを、ページを開いたときに削除します。"));
	}
	return parts;
}
// src/ui/panel.ts
var Panel = class {
	handlers;
	el;
	doc;
	make;
	constructor(parent, handlers) {
		this.handlers = handlers;
		this.doc = parent.ownerDocument;
		this.el = this.doc.createElement("div");
		this.el.className = "panel";
		this.el.hidden = true;
		this.el.setAttribute("role", "dialog");
		this.el.setAttribute("aria-label", "名前の登場シーン");
		parent.append(this.el);
		this.make = (tag, cls, text) => {
			const e = this.doc.createElement(tag);
			if (cls) e.className = cls;
			if (text !== void 0) e.textContent = text;
			return e;
		};
	}
	get isOpen() {
		return !this.el.hidden;
	}
	hide() {
		this.el.hidden = true;
		this.el.replaceChildren();
	}
	open(parts, keepScroll = false) {
		const top = this.el.scrollTop;
		this.el.replaceChildren(...parts);
		this.el.hidden = false;
		this.el.scrollTop = keepScroll ? top : 0;
	}
	/** 設定の画面を出す（keepScroll：設定を変えたときなど、スクロールの位置をそのままにする） */
	showSettings(model, handlers, keepScroll = false) {
		this.open(renderSettings(this.make, model, handlers), keepScroll);
	}
	show(c) {
		const el = this.make;
		const parts = [];
		const term = c.result?.term ?? "";
		const head = el("div", "head");
		head.append(el("div", "term", term || "名前を調べる"));
		const gear = el("button", "gear", "⚙");
		gear.type = "button";
		gear.setAttribute("aria-label", "設定");
		gear.addEventListener("click", () => this.handlers.onSettings());
		const close = el("button", "close", "✕");
		close.type = "button";
		close.setAttribute("aria-label", "閉じる");
		close.addEventListener("click", () => this.handlers.onClose());
		head.append(gear, close);
		parts.push(head);
		if (c.candidates.length > 1) {
			const chips = el("div", "chips");
			for (const cand of c.candidates) {
				const chip = el("button", cand === term ? "chip current" : "chip", cand);
				chip.type = "button";
				chip.addEventListener("click", () => this.handlers.onTerm(cand));
				chips.append(chip);
			}
			parts.push(chips);
		}
		const form = el("form", "manual");
		const input = el("input");
		input.type = "search";
		input.placeholder = "名前を入力";
		input.value = term;
		input.setAttribute("enterkeyhint", "search");
		const submit = el("button", void 0, "検索");
		submit.type = "submit";
		form.append(input, submit);
		form.addEventListener("submit", (e) => {
			e.preventDefault();
			const v = input.value.trim();
			if (v) this.handlers.onTerm(v);
		});
		parts.push(form);
		const r = c.result;
		if (!r) parts.push(el("p", "message", "名前を切り出せませんでした。上の欄に名前を入力してください。"));
		else if (!isSearchableTerm(normalize(r.term))) parts.push(el("p", "message", "1文字の名前は検索しません。2文字以上の名前を入力してください。"));
		else if (!r.first) parts.push(el("p", "message", "既読範囲には見つかりませんでした。候補を変えるか、名前を入力してください。"));
		else {
			parts.push(el("h3", void 0, "初登場"));
			parts.push(this.sceneBlock(c.work, r.first, r.first.hits[0], true));
			if (r.recent) {
				parts.push(el("h3", void 0, "直近の登場"));
				parts.push(this.sceneBlock(c.work, r.recent, r.recent.hits[r.recent.hits.length - 1], true));
			}
			if (r.others.length > 0) parts.push(this.othersBlock(c.work, r.others, c.unit));
		}
		let range = c.rangeText;
		if (r && r.first) range += `（${r.hitCount}か所、${r.total}シーン）`;
		parts.push(el("div", "range", range));
		if (c.note) parts.push(el("div", "range note", c.note));
		this.open(parts);
	}
	chapterTitle(work, chapterIndex) {
		return work.chapters[chapterIndex]?.title || work.title;
	}
	/**
	* 「その他の登場」（5.3の4、11章）：「他に◯章（話）で計◯回」を押すと、章（話）ごとの一覧が開く。
	* 一覧の各項目を開くと、引用を表示する。引用は、開いたときに初めて作る（シーンが多いときに重くならないように）
	*/
	othersBlock(work, groups, unit) {
		const el = this.make;
		const count = groups.reduce((n, g) => n + g.scenes.length, 0);
		const box = el("details", "others");
		box.append(el("summary", void 0, `その他の登場：他に${groups.length}${unit}で計${count}回`));
		for (const g of groups) {
			const item = el("details", "group");
			item.append(el("summary", void 0, `${this.chapterTitle(work, g.chapterIndex)}（${g.scenes.length}回）`));
			let filled = false;
			item.addEventListener("toggle", () => {
				if (!item.open || filled) return;
				filled = true;
				for (const s of g.scenes) item.append(this.sceneBlock(work, s, s.hits[0], false));
			});
			box.append(item);
		}
		return box;
	}
	sceneBlock(work, scene, jumpTo, withChapter) {
		const el = this.make;
		const box = el("div", "scene");
		if (withChapter) box.append(el("div", "chapter", this.chapterTitle(work, scene.chapterIndex)));
		if (scene.cutBefore) box.append(el("p", "ellipsis", "…"));
		for (const line of scene.lines) {
			if (line.type === "blank") {
				box.append(el("p", "blank"));
				continue;
			}
			const p = el("p");
			let pos = 0;
			for (const h of line.highlights) {
				p.append(line.text.slice(pos, h.start));
				p.append(el("mark", void 0, line.text.slice(h.start, h.end)));
				pos = h.end;
			}
			p.append(line.text.slice(pos));
			box.append(p);
		}
		if (scene.cutAfter) box.append(el("p", "ellipsis", "…"));
		const jump = el("button", "jump", "この場所へ ↗");
		jump.type = "button";
		jump.addEventListener("click", () => this.handlers.onJump(jumpTo));
		box.append(jump);
		return box;
	}
};
// src/ui/styles.ts
var STYLES = `
:host { all: initial; }
* { box-sizing: border-box; }

/* 見えている範囲にぴったり重ねる層（位置と大きさは viewport.ts で計算して入れる） */
.layer {
  position: fixed;
  left: 0;
  top: 0;
  width: 100vw;
  height: 100vh;
  z-index: 2147483646;
  transform-origin: 0 0;
  pointer-events: none;
}
.layer > * { pointer-events: auto; }

.btn {
  position: absolute;
  right: 16px;
  bottom: calc(16px + env(safe-area-inset-bottom));
  z-index: 2147483646;
  width: 48px;
  height: 48px;
  border-radius: 50%;
  border: 1px solid rgba(0, 0, 0, 0.15);
  background: rgba(255, 255, 255, 0.85);
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.2);
  font-size: 22px;
  line-height: 1;
  padding: 0;
  cursor: pointer;
  opacity: 0.55;
  -webkit-tap-highlight-color: transparent;
}
.btn.active { background: #ffb300; opacity: 1; }
.btn.error { background: #e53935; opacity: 1; }
.btn[hidden] { display: none; }

.panel {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 2147483647;
  max-height: 60%;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  background: #fff;
  color: #222;
  border-radius: 14px 14px 0 0;
  box-shadow: 0 -4px 16px rgba(0, 0, 0, 0.25);
  padding: 12px 16px calc(16px + env(safe-area-inset-bottom));
  font: 15px/1.7 -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Noto Sans JP", "Yu Gothic", sans-serif;
  text-align: left;
}
.panel[hidden] { display: none; }

.head { display: flex; align-items: center; gap: 8px; }
.term { font-size: 19px; font-weight: bold; flex: 1; word-break: break-all; }
.close {
  border: none;
  background: #eee;
  border-radius: 50%;
  width: 34px;
  height: 34px;
  font-size: 16px;
  cursor: pointer;
  color: #333;
}

.chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0; }
.chip {
  border: 1px solid #bbb;
  background: #fff;
  border-radius: 999px;
  padding: 3px 12px;
  font: inherit;
  font-size: 14px;
  color: #333;
  cursor: pointer;
}
.chip.current { background: #333; border-color: #333; color: #fff; }

.manual { display: flex; gap: 6px; margin: 4px 0 8px; }
.manual input {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: 16px; /* iPhone で入力時に画面が拡大されないように 16px 以上にする */
  padding: 4px 8px;
  border: 1px solid #bbb;
  border-radius: 6px;
}
.manual button {
  font: inherit;
  font-size: 14px;
  padding: 4px 12px;
  border: 1px solid #888;
  border-radius: 6px;
  background: #f5f5f5;
  color: #222;
  cursor: pointer;
}

.message { color: #555; margin: 8px 0; }

h3 { font-size: 13px; color: #777; margin: 14px 0 4px; font-weight: normal; }
.scene { border-left: 3px solid #ffb300; padding: 2px 0 2px 10px; }
.chapter { font-size: 13px; color: #777; }
.scene p { margin: 0; white-space: pre-wrap; }
.scene p.blank { height: 0.8em; }
.scene p.ellipsis { color: #999; }
mark { background: #ffe082; color: inherit; padding: 0; }
.jump {
  margin-top: 4px;
  border: none;
  background: none;
  color: #1565c0;
  font: inherit;
  font-size: 14px;
  padding: 2px 0;
  cursor: pointer;
}
.gear, .back {
  border: none;
  background: #eee;
  border-radius: 17px;
  height: 34px;
  min-width: 34px;
  font: inherit;
  font-size: 16px;
  cursor: pointer;
  color: #333;
}
.back { font-size: 14px; padding: 0 12px; }

/* その他の登場（開くと一覧、各項目を開くと引用） */
.others { margin-top: 14px; }
.others summary { cursor: pointer; color: #1565c0; padding: 4px 0; }
.others .group { margin-left: 12px; }
.others .group summary { color: #333; }
.others .group .scene { margin: 4px 0 10px; }

/* 設定 */
.setting-row { display: flex; flex-wrap: wrap; gap: 8px 16px; }
.setting { display: flex; align-items: center; gap: 8px; margin: 6px 0; }
.setting select { font: inherit; font-size: 16px; padding: 2px 6px; }
.hint { font-size: 13px; color: #777; margin: 4px 0 8px; }
.storage-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; margin: 6px 0; }
.storage-label { min-width: 6.5em; }
.storage-usage { color: #555; flex: 1; }
.panel button.danger, .confirm button {
  font: inherit;
  font-size: 14px;
  padding: 4px 12px;
  border-radius: 6px;
  border: 1px solid #888;
  background: #f5f5f5;
  color: #222;
  cursor: pointer;
}
.panel button.danger { border-color: #c62828; color: #c62828; background: #fff; }
.panel button.danger:disabled { border-color: #ccc; color: #aaa; cursor: default; }
.confirm { background: #fff3f3; border-radius: 8px; padding: 8px 10px; margin: 8px 0; }
.confirm p { margin: 0 0 6px; }
.confirm button { margin-right: 8px; }

.range { font-size: 13px; color: #777; margin-top: 14px; border-top: 1px solid #eee; padding-top: 8px; }
.range.note { margin-top: 4px; border-top: none; padding-top: 0; color: #a15c00; }

.flash {
  position: absolute;
  z-index: 2147483645;
  background: rgba(255, 179, 0, 0.45);
  border-radius: 3px;
  pointer-events: none;
  transition: opacity 0.6s;
}
`;
// src/ui/viewport.ts
/**
* 見えている範囲に重ねる層の、位置・大きさ・拡大率を求める。
* 層の中の 1px が、画面上でいつも同じ大きさ（拡大率1のときの1px）に見えるようにする。
*/
function layerBox(vv) {
	const scale = vv.scale > 0 ? vv.scale : 1;
	return {
		left: vv.offsetLeft,
		top: vv.offsetTop,
		width: vv.width * scale,
		height: vv.height * scale,
		zoom: 1 / scale
	};
}
// src/main.ts
/** 使えるアダプタ（サイトを追加するときは、ここに1つ加える） */
var ADAPTERS = [aozoraAdapter, kakuyomuAdapter];
/** 検索範囲の表示（5.3の5） */
var RANGE_TEXT_AOZORA = "この位置より前の本文を検索しました";
var rangeTextKakuyomu = (n) => `保存済みの${n}話を検索しました`;
var UNSAVED_NOTE = "未保存の話があります（開くと検索対象に加わります）";
var DELETED_MESSAGE = "削除しました。表示中の話は、次にページを開いたときに、また保存されます。";
/**
* 別の話の「この場所へ」で、開いたページに場所を伝えるための、URLの # の後ろの部分。
* 「#novel-lookup-jump=行.行の中の位置.文字数」（行は、その話の本文の中の番号）。
* # の後ろはサイトのサーバーには送られない
*/
var JUMP_HASH = /^#novel-lookup-jump=(\d+)\.(\d+)\.(\d+)$/;
/** 「この場所へ」で強調表示を消すまでの時間（ミリ秒） */
var FLASH_MS = 2500;
function start(win = window, options = {}) {
	try {
		const url = options.url ?? new URL(win.location.href);
		const adapter = (options.adapters ?? ADAPTERS).find((a) => a.match(url));
		if (!adapter) return;
		const page = adapter.readPage(win.document, url);
		if (!page || page.lines.length === 0) return;
		new App(win, page, options);
	} catch (e) {
		console.error("[novel-lookup]", e);
	}
}
var App = class {
	win;
	page;
	doc;
	host;
	shadow;
	/** 🔍ボタンとパネルを入れる層（見えている範囲に重ねる。viewport.ts） */
	layer;
	button;
	panel;
	active = false;
	prepared = null;
	preparing = null;
	/** 準備をやり直したとき（保存データを削除したときなど）に、古い準備の結果を使わないための番号 */
	generation = 0;
	tap = null;
	/** タップした場所（ページの中の行と位置）。設定を変えたあとに調べ直すときに使う */
	tapPoint = null;
	/** 今表示している検索語 */
	term = null;
	failed = false;
	navigate;
	/** 保存先（設定は両方のサイトで、本文はカクヨムだけ保存する） */
	store;
	/** カクヨム：開いた話の保存が終わるのを待つためのもの */
	saved = null;
	settings = { ...DEFAULT_SETTINGS };
	/** 設定の画面を出しているときの中身 */
	settingsModel = null;
	constructor(win, page, options) {
		this.win = win;
		this.page = page;
		this.doc = win.document;
		this.navigate = options.navigate ?? ((url) => win.location.assign(url));
		this.host = this.doc.createElement("div");
		this.host.setAttribute("data-novel-lookup", "");
		this.shadow = this.host.attachShadow({ mode: "open" });
		const style = this.doc.createElement("style");
		style.textContent = STYLES;
		this.shadow.append(style);
		this.layer = this.doc.createElement("div");
		this.layer.className = "layer";
		this.shadow.append(this.layer);
		this.button = new LookupButton(this.layer, () => this.guard(() => this.setActive(!this.active)));
		this.panel = new Panel(this.layer, {
			onClose: () => this.guard(() => this.closePanel()),
			onTerm: (term) => this.guard(() => this.search(term)),
			onJump: (hit) => this.guard(() => this.jump(hit)),
			onSettings: () => this.guard(() => this.openSettings())
		});
		this.doc.body.append(this.host);
		this.watchViewport();
		this.store = Promise.resolve(options.store ?? openStore(win.indexedDB));
		this.store.then((s) => s.getSettings()).then((v) => this.settings = v).catch((e) => console.warn("[novel-lookup] 設定を読み出せませんでした", e));
		if (page.episode) {
			const episodePage = page;
			this.saved = this.store.then(async (s) => {
				await autoDelete(s, page.workKey);
				return saveEpisode(s, episodePage);
			});
			this.saved.catch((e) => this.fail(e));
			this.jumpFromHash();
		}
	}
	clickListener = (e) => this.onClick(e);
	/**
	* 本文のタップを受け取るかどうかを切り替え、本文の要素の見た目を合わせる。
	* - iPhone の Safari は、ふつうの文字の要素では document までクリックが届かないことがあるので、
	*   本文の要素そのものに（ほかより先に受け取れるように capture で）登録する
	* - 登録している間、iPhone では本文全体がタップのたびに灰色に光るので、それを消す。
	*   サイトの見た目に影響しないように、調べるモードの間だけ登録する
	*/
	listenTaps(on) {
		const root = this.page.root;
		const st = root.style;
		if (on) {
			root.addEventListener("click", this.clickListener, true);
			st.cursor = "pointer";
			st.webkitTapHighlightColor = "transparent";
		} else {
			root.removeEventListener("click", this.clickListener, true);
			st.cursor = "";
			st.webkitTapHighlightColor = "";
		}
	}
	/** 見えている範囲が変わる（指で拡大・縮小、スクロール、キーボードの表示など）たびに、層を合わせ直す */
	watchViewport() {
		let queued = false;
		const update = () => {
			queued = false;
			this.guard(() => this.fitLayer());
		};
		const schedule = () => {
			if (queued) return;
			queued = true;
			this.win.requestAnimationFrame(update);
		};
		const vv = this.win.visualViewport;
		vv?.addEventListener("resize", schedule);
		vv?.addEventListener("scroll", schedule);
		this.win.addEventListener("resize", schedule);
		this.fitLayer();
	}
	fitLayer() {
		const vv = this.win.visualViewport;
		if (!vv) return;
		const box = layerBox(vv);
		const st = this.layer.style;
		st.left = `${box.left}px`;
		st.top = `${box.top}px`;
		st.width = `${box.width}px`;
		st.height = `${box.height}px`;
		st.transform = box.zoom === 1 ? "" : `scale(${box.zoom})`;
	}
	/** 処理を try/catch で囲む（12章） */
	guard(fn) {
		if (this.failed) return;
		try {
			fn();
		} catch (e) {
			this.fail(e);
		}
	}
	/** エラーになったら、🔍ボタンにエラー表示を出し、それ以降は何もしない */
	fail(e) {
		if (this.failed) return;
		this.failed = true;
		console.error("[novel-lookup]", e);
		this.panel.hide();
		this.button.setHidden(false);
		this.button.setError(e instanceof Error ? e.message : String(e));
		this.listenTaps(false);
	}
	/**
	* 調べる準備をする。
	* - 青空文庫：ブロック分割はページを開いてから最初に調べるときに1回だけ行う（4.2）
	* - カクヨム：保存が終わるのを待ってから、保存した話を読み出してつなぐ
	*/
	prepare() {
		const page = this.page;
		if (!page.episode || !this.saved) {
			const work = buildWork(page.workTitle, page.lines);
			return {
				work,
				part: work.parts[0],
				rangeText: RANGE_TEXT_AOZORA
			};
		}
		const store = this.store;
		const saved = this.saved;
		return (async () => {
			await saved;
			const lib = await loadLibrary(await store, page);
			return {
				work: lib.work,
				part: currentPart(lib.work),
				rangeText: rangeTextKakuyomu(lib.searchedCount),
				...lib.hasUnsaved ? { note: UNSAVED_NOTE } : {}
			};
		})();
	}
	/** 準備ができたら fn を呼ぶ（準備がまだなら、終わってから呼ぶ） */
	withPrepared(fn) {
		if (this.prepared) {
			fn(this.prepared);
			return;
		}
		if (!this.preparing) {
			const r = this.prepare();
			if (!(r instanceof Promise)) {
				this.prepared = r;
				fn(r);
				return;
			}
			const gen = this.generation;
			this.preparing = r.then((p) => {
				if (gen === this.generation) this.prepared = p;
				return p;
			});
			this.preparing.catch((e) => this.fail(e));
		}
		const gen = this.generation;
		this.preparing.then((p) => {
			if (gen === this.generation) this.guard(() => fn(p));
		}).catch(() => {});
	}
	/** 準備をやり直す（保存データを削除したとき） */
	resetPrepared() {
		this.generation++;
		this.prepared = null;
		this.preparing = null;
	}
	setActive(on) {
		this.active = on;
		this.button.setActive(on);
		this.listenTaps(on);
		if (on) this.withPrepared(() => {});
		else this.closePanel();
	}
	/**
	* パネルだけを閉じて、🔍ボタンを戻す。調べるモードは続ける（2026-12-24 変更。5.2）。
	* ✕、「この場所へ」、設定の画面から戻ったときに使う。モードを終えるのは🔍だけ
	*/
	closePanel() {
		this.panel.hide();
		this.button.setHidden(false);
		this.tap = null;
		this.tapPoint = null;
		this.term = null;
		this.settingsModel = null;
	}
	onClick(e) {
		if (!this.active || this.failed) return;
		e.preventDefault();
		e.stopPropagation();
		this.guard(() => this.onTap(e.clientX, e.clientY));
	}
	onTap(x, y) {
		const point = caretFromPoint(this.doc, x, y);
		if (!point) return;
		const lp = this.page.map.locate(point.node, point.offset);
		if (!lp) return;
		this.withPrepared((p) => {
			if (!this.active) return;
			const tap = tapAt(p.work, p.part.lineStart + lp.line, lp.offset);
			if (!tap) return;
			this.tap = tap;
			this.tapPoint = lp;
			this.settingsModel = null;
			const first = tap.candidates[0];
			if (first) this.search(first.term);
			else {
				this.term = null;
				this.showPanel(p, void 0);
			}
		});
	}
	/** 引用の範囲（設定の前後のブロック数を使う） */
	excerptOptions() {
		return {
			...DEFAULT_EXCERPT_OPTIONS,
			before: this.settings.before,
			after: this.settings.after
		};
	}
	search(term) {
		const p = this.prepared;
		if (!p || !this.tap) return;
		this.term = term;
		this.settingsModel = null;
		this.showPanel(p, lookup(p.work, term, this.tap.limit, this.excerptOptions()));
	}
	/** 設定の画面から戻ったとき：同じ場所・同じ検索語で調べ直す（設定や保存データが変わっているため） */
	refresh() {
		const lp = this.tapPoint;
		const term = this.term;
		this.settingsModel = null;
		if (!lp) {
			this.closePanel();
			return;
		}
		this.withPrepared((p) => {
			if (!this.active) return;
			const tap = tapAt(p.work, p.part.lineStart + lp.line, lp.offset);
			if (!tap) {
				this.closePanel();
				return;
			}
			this.tap = tap;
			if (term) this.search(term);
			else this.showPanel(p, void 0);
		});
	}
	/** ⚙：設定の画面を出す（5.4） */
	openSettings() {
		this.settingsModel = { settings: { ...this.settings } };
		this.renderSettings();
		if (this.page.episode) this.updateUsage();
	}
	renderSettings(keepScroll = false) {
		const m = this.settingsModel;
		if (!m) return;
		this.panel.showSettings(m, {
			onBack: () => this.guard(() => this.refresh()),
			onClose: () => this.guard(() => this.closePanel()),
			onChange: (s) => this.guard(() => this.changeSettings(s)),
			onConfirm: (t) => this.guard(() => {
				m.confirming = t;
				m.message = void 0;
				this.renderSettings(true);
			}),
			onDelete: (t) => this.guard(() => this.deleteData(t))
		}, keepScroll);
	}
	/** 保存データの量を読み出して、設定の画面に出す（カクヨムのみ） */
	updateUsage() {
		const m = this.settingsModel;
		this.store.then(async (s) => ({
			work: await s.usage(this.page.workKey),
			all: await s.usage()
		})).then((storage) => {
			if (this.settingsModel !== m || !m) return;
			m.storage = storage;
			this.guard(() => this.renderSettings(true));
		}).catch((e) => console.warn("[novel-lookup] 保存データの量を読み出せませんでした", e));
	}
	changeSettings(s) {
		this.settings = s;
		if (this.settingsModel) this.settingsModel.settings = { ...s };
		this.store.then((st) => st.putSettings(s)).catch((e) => console.warn("[novel-lookup] 設定を保存できませんでした", e));
		this.renderSettings(true);
	}
	/** 保存データを削除する（確認のあと） */
	deleteData(target) {
		const m = this.settingsModel;
		if (!m) return;
		this.store.then((s) => target === "work" ? s.deleteWork(this.page.workKey) : s.deleteAll()).then(() => {
			this.resetPrepared();
			if (this.settingsModel !== m) return;
			m.confirming = void 0;
			m.message = DELETED_MESSAGE;
			this.guard(() => this.renderSettings(true));
			this.updateUsage();
		}).catch((e) => {
			console.warn("[novel-lookup] 削除できませんでした", e);
			if (this.settingsModel !== m) return;
			m.confirming = void 0;
			m.message = "削除できませんでした。";
			this.guard(() => this.renderSettings(true));
		});
	}
	showPanel(p, result) {
		if (!this.tap) return;
		this.panel.show({
			work: p.work,
			candidates: this.tap.candidates.map((c) => c.term),
			result,
			rangeText: p.rangeText,
			note: p.note,
			unit: this.page.episode ? "話" : "章"
		});
		this.button.setHidden(true);
	}
	/** 「この場所へ」：本文の該当箇所までスクロールし、しばらく色を付ける（5.3） */
	jump(hit) {
		const p = this.prepared;
		if (!p) return;
		const work = p.work;
		const from = linePointOf(work, {
			blockIndex: hit.blockIndex,
			offset: hit.start
		});
		const to = linePointOf(work, {
			blockIndex: hit.blockIndex,
			offset: hit.end
		});
		if (!from || !to) return;
		const part = partOfLine(work, from.line);
		if (!part) return;
		const line = from.line - part.lineStart;
		const length = to.line === from.line ? to.offset - from.offset : 0;
		this.closePanel();
		if (!part.current) {
			if (part.url) this.navigate(`${part.url}#novel-lookup-jump=${line}.${from.offset}.${length}`);
			return;
		}
		this.scrollToText(line, from.offset, length);
	}
	/** 別の話から「この場所へ」で開かれたときは、URLの # の後ろに書かれた場所までスクロールする */
	jumpFromHash() {
		const m = JUMP_HASH.exec(this.win.location.hash);
		if (!m) return;
		const loc = this.win.location;
		this.win.history.replaceState(this.win.history.state, "", loc.pathname + loc.search);
		this.win.setTimeout(() => this.guard(() => this.scrollToText(Number(m[1]), Number(m[2]), Number(m[3]))), 300);
	}
	/** 表示中のページの本文の、行 line の offset から length 文字の場所へスクロールし、色を付ける */
	scrollToText(line, offset, length) {
		const a = this.page.map.resolve(line, offset);
		if (!a) return;
		const b = length > 0 ? this.page.map.resolve(line, offset + length) : null;
		this.showRange(a, b);
	}
	showRange(a, b) {
		const range = this.doc.createRange();
		range.setStart(a.node, a.offset);
		if (b) range.setEnd(b.node, b.offset);
		else range.collapse(true);
		const top = range.getBoundingClientRect().top + this.win.scrollY - this.win.innerHeight / 3;
		this.win.scrollTo({
			top: Math.max(0, top),
			behavior: "smooth"
		});
		this.flash(range);
	}
	/** range の場所に、しばらく色を付ける */
	flash(range) {
		const boxes = [];
		for (const r of Array.from(range.getClientRects())) {
			if (r.width === 0 && r.height === 0) continue;
			const box = this.doc.createElement("div");
			box.className = "flash";
			box.style.left = `${r.left + this.win.scrollX - 2}px`;
			box.style.top = `${r.top + this.win.scrollY - 2}px`;
			box.style.width = `${r.width + 4}px`;
			box.style.height = `${r.height + 4}px`;
			boxes.push(box);
		}
		this.shadow.append(...boxes);
		this.win.setTimeout(() => {
			for (const b of boxes) b.style.opacity = "0";
			this.win.setTimeout(() => boxes.forEach((b) => b.remove()), 700);
		}, FLASH_MS);
	}
};
if (!globalThis.__NOVEL_LOOKUP_MANUAL_START__) start();
// reader/episodeView.ts
/** 1行を <p> にする。ルビは <ruby>親文字<rt>読み</rt></ruby>、空行は <p><br></p> */
function lineElement(doc, line) {
	const p = doc.createElement("p");
	if (line.text === "") {
		p.append(doc.createElement("br"));
		return p;
	}
	let at = 0;
	for (const r of [...line.rubies].sort((a, b) => a.start - b.start)) {
		if (r.start < at || r.end > line.text.length) continue;
		if (r.start > at) p.append(line.text.slice(at, r.start));
		const ruby = doc.createElement("ruby");
		const rt = doc.createElement("rt");
		rt.textContent = r.reading;
		ruby.append(line.text.slice(r.start, r.end), rt);
		p.append(ruby);
		at = r.end;
	}
	if (at < line.text.length) p.append(line.text.slice(at));
	return p;
}
/** なろうと同じ形の、話のページの中身を作る */
function renderEpisode(doc, ncode, workTitle, ep) {
	const article = doc.createElement("article");
	article.className = "r-episode";
	const announce = doc.createElement("div");
	announce.className = "c-announce";
	announce.hidden = true;
	const workLink = doc.createElement("a");
	workLink.href = `https://ncode.syosetu.com/${ncode}/`;
	workLink.textContent = workTitle;
	announce.append(workLink);
	const title = doc.createElement("h1");
	title.className = "p-novel__title";
	title.textContent = ep.title;
	const body = doc.createElement("div");
	body.className = "p-novel__body";
	const text = doc.createElement("div");
	text.className = "p-novel__text";
	text.append(...ep.lines.map((l) => lineElement(doc, l)));
	body.append(text);
	const pager = doc.createElement("div");
	pager.className = "c-pager";
	pager.hidden = true;
	const link = (cls, id) => {
		if (!id) return;
		const a = doc.createElement("a");
		a.className = `c-pager__item ${cls}`;
		a.href = narouEpisodeUrl(ncode, id);
		pager.append(a);
	};
	link("c-pager__item--before", ep.prevEpisodeId);
	link("c-pager__item--next", ep.nextEpisodeId);
	article.append(announce, title, body, pager);
	return article;
}
// tryout/narouLibrary.ts
/**
* 保存ページのHTMLを読む。なろうの話のページでなければ null。
* ページのURLはページの中の og:url から読む。ないときは fallbackUrl を使う（手順10：Webアーカイブに書いてあるURL）
*/
function parseSavedPage(html, fallbackUrl = "") {
	const doc = new DOMParser().parseFromString(html, "text/html");
	const og = doc.querySelector("meta[property=\"og:url\"]")?.getAttribute("content") || fallbackUrl;
	let url;
	try {
		url = new URL(og);
	} catch {
		return null;
	}
	const m = /^\/(n\d+[a-z]+)\/(\d+)\/?$/i.exec(url.pathname);
	if (!m || !narouAdapter.match(url)) return null;
	return {
		ncode: m[1].toLowerCase(),
		episodeId: String(Number(m[2])),
		url,
		doc
	};
}
/** 保存ページを読み取る（本文・タイトル・前後のリンク） */
function readSavedPage(p) {
	const page = narouAdapter.readPage(p.doc, p.url);
	return page?.episode ? page : null;
}
// reader/webarchive.ts
var MAGIC = "bplist00";
/** バイナリ形式のプロパティリストを、必要なところだけ読む */
var BPlist = class {
	b;
	offsets = [];
	refSize;
	top;
	constructor(b) {
		this.b = b;
		if (b.length < 40) throw new Error("短すぎる");
		for (let i = 0; i < 8; i++) if (b[i] !== MAGIC.charCodeAt(i)) throw new Error("bplist00 ではない");
		const t = b.length - 32;
		const offSize = b[t + 6];
		this.refSize = b[t + 7];
		const count = this.uint(t + 8, 8);
		this.top = this.uint(t + 16, 8);
		const table = this.uint(t + 24, 8);
		if (!offSize || !this.refSize || table + count * offSize > t) throw new Error("トレーラがおかしい");
		for (let i = 0; i < count; i++) this.offsets.push(this.uint(table + i * offSize, offSize));
	}
	/** p から n バイトの、符号なしの整数（大きい桁が先） */
	uint(p, n) {
		if (p < 0 || p + n > this.b.length) throw new Error("範囲外");
		let v = 0;
		for (let i = 0; i < n; i++) v = v * 256 + this.b[p + i];
		return v;
	}
	/** i 番目のオブジェクトの種類と、中身の始まりと、長さ */
	head(i) {
		const at = this.offsets[i];
		if (at === void 0) throw new Error("オブジェクトがない");
		const m = this.b[at];
		const type = m >> 4;
		let n = m & 15;
		let p = at + 1;
		if (n === 15 && type !== 0 && type !== 1) {
			const im = this.b[p];
			if (im >> 4 !== 1) throw new Error("長さの書き方がおかしい");
			const size = 1 << (im & 15);
			n = this.uint(p + 1, size);
			p += 1 + size;
		}
		return {
			type,
			p,
			n
		};
	}
	/** 辞書を、キー → オブジェクトの番号 の形で読む（値の中身はまだ読まない） */
	dict(i) {
		const { type, p, n } = this.head(i);
		if (type !== 13) throw new Error("辞書ではない");
		const map = /* @__PURE__ */ new Map();
		for (let k = 0; k < n; k++) {
			const key = this.string(this.uint(p + k * this.refSize, this.refSize));
			map.set(key, this.uint(p + (n + k) * this.refSize, this.refSize));
		}
		return map;
	}
	/** 文字列（ASCII または UTF-16） */
	string(i) {
		const { type, p, n } = this.head(i);
		if (type === 5) {
			if (p + n > this.b.length) throw new Error("範囲外");
			return String.fromCharCode(...this.b.subarray(p, p + n));
		}
		if (type === 6) {
			if (p + n * 2 > this.b.length) throw new Error("範囲外");
			let s = "";
			for (let k = 0; k < n; k++) s += String.fromCharCode(this.uint(p + k * 2, 2));
			return s;
		}
		throw new Error("文字列ではない");
	}
	/** バイト列 */
	data(i) {
		const { type, p, n } = this.head(i);
		if (type !== 4) throw new Error("バイト列ではない");
		if (p + n > this.b.length) throw new Error("範囲外");
		return this.b.subarray(p, p + n);
	}
};
/** バイト列を文字に直す。文字コードの名前が分からなければ UTF-8 として読む */
function decode(bytes, encoding) {
	try {
		return new TextDecoder(encoding || "utf-8").decode(bytes);
	} catch {
		return new TextDecoder("utf-8").decode(bytes);
	}
}
/** Webアーカイブのページ本体（HTML）を取り出す。Webアーカイブでない、または HTML のページでなければ null */
function readWebArchive(buffer) {
	try {
		const plist = new BPlist(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));
		const main = plist.dict(plist.top).get("WebMainResource");
		if (main === void 0) return null;
		const res = plist.dict(main);
		const str = (key) => {
			const ref = res.get(key);
			return ref === void 0 ? void 0 : plist.string(ref);
		};
		const dataRef = res.get("WebResourceData");
		const mime = str("WebResourceMIMEType");
		if (dataRef === void 0 || mime && mime !== "text/html") return null;
		return {
			url: str("WebResourceURL") ?? "",
			html: decode(plist.data(dataRef), str("WebResourceTextEncodingName"))
		};
	} catch {
		return null;
	}
}
// reader/importFiles.ts
var NOT_WEBARCHIVE = "Webアーカイブではありません";
var NOT_EPISODE = "なろうの話のページではありません";
var SAVE_FAILED = "保存できませんでした";
/** ファイルを1つずつ取り込む。同じ話をもう一度取り込んだときは、新しい内容に置き換える */
async function importFiles(store, files) {
	const result = {
		added: 0,
		replaced: 0,
		failed: [],
		workKeys: []
	};
	const have = /* @__PURE__ */ new Map();
	for (const file of files) {
		let archive;
		try {
			archive = readWebArchive(await file.arrayBuffer());
		} catch {
			archive = null;
		}
		if (!archive) {
			result.failed.push({
				name: file.name,
				reason: NOT_WEBARCHIVE
			});
			continue;
		}
		const saved = parseSavedPage(archive.html, archive.url);
		const page = saved && readSavedPage(saved);
		if (!saved || !page) {
			result.failed.push({
				name: file.name,
				reason: NOT_EPISODE
			});
			continue;
		}
		const workKey = page.workKey;
		if (!have.has(workKey)) have.set(workKey, new Set((await store.episodesOf(workKey)).map((e) => e.episodeId)));
		const known = have.get(workKey);
		if (!await saveEpisode(store, page)) {
			result.failed.push({
				name: file.name,
				reason: SAVE_FAILED
			});
			continue;
		}
		if (known.has(page.episode.episodeId)) result.replaced++;
		else result.added++;
		known.add(page.episode.episodeId);
		if (!result.workKeys.includes(workKey)) result.workKeys.push(workKey);
	}
	return result;
}
/** 取り込みの結果を、画面に出す文にする */
function describeImport(r) {
	const parts = [];
	if (r.added) parts.push(`${r.added}話を取り込みました`);
	if (r.replaced) parts.push(`${r.replaced}話は取り込み済みだったので、新しい内容に置き換えました`);
	if (r.failed.length) parts.push(`${r.failed.length}個のファイルは読めませんでした（${r.failed.map((f) => `${f.name}：${f.reason}`).join("、")}）`);
	return parts.length ? `${parts.join("。")}。` : "ファイルが選ばれていません。";
}
// reader/positions.ts
var DB_NAME = "novel-reader";
var STORE = "positions";
function done(req) {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}
var IdbPositions = class {
	db;
	constructor(db) {
		this.db = db;
		db.onversionchange = () => db.close();
	}
	get(workKey) {
		return done(this.db.transaction(STORE, "readonly").objectStore(STORE).get(workKey));
	}
	async put(pos) {
		await done(this.db.transaction(STORE, "readwrite").objectStore(STORE).put(pos));
	}
	async delete(workKey) {
		await done(this.db.transaction(STORE, "readwrite").objectStore(STORE).delete(workKey));
	}
};
var MemoryPositions = class {
	map = /* @__PURE__ */ new Map();
	async get(workKey) {
		const p = this.map.get(workKey);
		return p && { ...p };
	}
	async put(pos) {
		this.map.set(pos.workKey, { ...pos });
	}
	async delete(workKey) {
		this.map.delete(workKey);
	}
};
/** 読んだ位置の保存先を開く。IndexedDB が使えないときは、メモリに置く（ページを移ると消える） */
async function openPositions(idb) {
	if (!idb) return new MemoryPositions();
	try {
		return new IdbPositions(await new Promise((resolve, reject) => {
			const req = idb.open(DB_NAME, 1);
			req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "workKey" });
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
			req.onblocked = () => reject(/* @__PURE__ */ new Error("IndexedDB を開けませんでした"));
		}));
	} catch (e) {
		console.warn("[novel-reader] 読んだ位置を保存できないため、メモリに置きます", e);
		return new MemoryPositions();
	}
}
// reader/reader.ts
var NCODE = /^n\d+[a-z]+$/i;
var app = document.getElementById("app");
/** 要素を作る小さな道具 */
function el(tag, props = {}, ...children) {
	const e = Object.assign(document.createElement(tag), props);
	e.append(...children);
	return e;
}
var shelfUrl = () => "./";
var tocUrl = (ncode) => `./?work=${ncode}`;
var episodeUrl = (ncode, id) => `./?work=${ncode}&ep=${id}`;
var workKeyOf = (ncode) => `narou:${ncode}`;
var episodeLabel = (e) => e.title || `第${e.episodeId}話`;
/** 上の帯（戻るリンクと見出し） */
function topBar(back, title) {
	const bar = el("header", { className: "r-bar" });
	if (back) bar.append(el("a", {
		href: back.href,
		className: "r-back"
	}, back.text));
	bar.append(el("span", { className: "r-bar-title" }, title));
	return bar;
}
async function showShelf(store, positions) {
	document.title = "保存ページリーダー";
	const message = el("p", { className: "r-message" });
	const input = el("input", {
		type: "file",
		multiple: true,
		className: "r-file"
	});
	const list = el("div", { className: "r-works" });
	input.addEventListener("change", async () => {
		const files = Array.from(input.files ?? []);
		if (files.length === 0) return;
		message.textContent = `${files.length}個のファイルを取り込んでいます…`;
		const result = await importFiles(store, files);
		message.textContent = describeImport(result);
		input.value = "";
		await renderWorks(store, positions, list);
	});
	app.replaceChildren(topBar(null, "保存ページリーダー"), el("section", { className: "r-import" }, el("label", { className: "r-button" }, "Webアーカイブを取り込む", input), el("p", { className: "r-note" }, "iPhone の Safari で保存した、小説家になろうの話（.webarchive）を選んでください。まとめて選べます。"), message), list, el("details", { className: "r-help" }, el("summary", {}, "iPhone で話を保存する方法"), el("ol", {}, el("li", {}, "Safari で、保存したい話のページを開く"), el("li", {}, "共有ボタン（□に↑）→「ファイルに保存」を押す"), el("li", {}, "上の「オプション」で「Webアーカイブ」を選ぶ（一度選ぶと、次からも同じになることが多い）"), el("li", {}, "保存先のフォルダを選んで「保存」"), el("li", {}, "このリーダーの「Webアーカイブを取り込む」で、保存したファイルを選ぶ")), el("p", {}, "1話ずつ、自分で開いたページを保存してください。リーダーがサイトからページを取りに行くことはありません。")));
	await renderWorks(store, positions, list);
}
async function renderWorks(store, positions, list) {
	const works = (await store.listWorks()).filter((w) => w.site === "narou");
	if (works.length === 0) {
		list.replaceChildren(el("p", { className: "r-empty" }, "まだ作品がありません。上のボタンから、保存した話を取り込んでください。"));
		return;
	}
	const rows = await Promise.all(works.map(async (w) => ({
		w,
		eps: orderEpisodes(await store.episodesOf(w.key)),
		pos: await positions.get(w.key)
	})));
	rows.sort((a, b) => Math.max(b.pos?.at ?? 0, b.w.lastOpenedAt) - Math.max(a.pos?.at ?? 0, a.w.lastOpenedAt));
	list.replaceChildren(...rows.map((r) => workCard(store, positions, list, r.w, r.eps, r.pos)));
}
function workCard(store, positions, list, w, eps, pos) {
	const ncode = w.workId;
	const resume = pos && eps.find((e) => e.episodeId === pos.episodeId);
	const first = eps[0];
	const actions = el("div", { className: "r-actions" });
	if (resume) actions.append(el("a", {
		className: "r-button",
		href: episodeUrl(ncode, resume.episodeId)
	}, `続きから：${episodeLabel(resume)}`));
	else if (first) actions.append(el("a", {
		className: "r-button",
		href: episodeUrl(ncode, first.episodeId)
	}, `読む：${episodeLabel(first)}`));
	actions.append(el("a", {
		className: "r-button r-sub",
		href: tocUrl(ncode)
	}, "目次"));
	const del = el("button", {
		type: "button",
		className: "r-button r-danger"
	}, "削除");
	del.addEventListener("click", async () => {
		if (!confirm(`「${w.title}」の保存データ（${eps.length}話と読んだ位置）を削除しますか？`)) return;
		await store.deleteWork(w.key);
		await positions.delete(w.key);
		await renderWorks(store, positions, list);
	});
	actions.append(del);
	return el("article", { className: "r-work" }, el("h2", {}, w.title), el("p", { className: "r-meta" }, `保存した話：${eps.length}話`), actions);
}
async function showToc(store, positions, ncode) {
	const workKey = workKeyOf(ncode);
	const [eps, works, pos] = await Promise.all([
		store.episodesOf(workKey),
		store.listWorks(),
		positions.get(workKey)
	]);
	const title = works.find((w) => w.key === workKey)?.title ?? ncode;
	document.title = `目次：${title}`;
	const back = {
		href: shelfUrl(),
		text: "← 本棚"
	};
	if (eps.length === 0) {
		app.replaceChildren(topBar(back, title), el("p", { className: "r-empty" }, "この作品の話は保存されていません。"));
		return;
	}
	const list = el("ol", { className: "r-toc" });
	for (const it of buildToc(eps, pos?.episodeId ?? "")) if (it.kind === "gap") {
		const text = it.where === "before" ? "（これより前に、保存していない話があります）" : it.where === "after" ? "（これより後に、保存していない話があります）" : "（この間に、保存していない話があります）";
		list.append(el("li", { className: "r-gap" }, text));
	} else {
		const li = el("li", {}, el("a", { href: episodeUrl(ncode, it.episodeId) }, episodeLabel(it)));
		if (it.current) {
			li.className = "r-current";
			li.append(el("span", { className: "r-mark" }, "（続きはここ）"));
		}
		list.append(li);
	}
	app.replaceChildren(topBar(back, title), el("p", { className: "r-meta" }, `保存した話：${eps.length}話`), list);
	list.querySelector(".r-current")?.scrollIntoView({ block: "center" });
}
async function showEpisode(store, positions, ncode, episodeId) {
	const workKey = workKeyOf(ncode);
	const [eps, works, pos] = await Promise.all([
		store.episodesOf(workKey),
		store.listWorks(),
		positions.get(workKey)
	]);
	const ep = eps.find((e) => e.episodeId === episodeId);
	const workTitle = works.find((w) => w.key === workKey)?.title ?? ncode;
	if (!ep) {
		app.replaceChildren(topBar({
			href: tocUrl(ncode),
			text: "← 目次"
		}, workTitle), el("p", { className: "r-empty" }, "この話は保存されていません。"));
		return;
	}
	document.title = `${episodeLabel(ep)}：${workTitle}`;
	const saved = new Set(eps.map((e) => e.episodeId));
	const nav = el("nav", { className: "r-nav" });
	const navLink = (id, text) => {
		if (id && saved.has(id)) return el("a", {
			className: "r-button r-sub",
			href: episodeUrl(ncode, id)
		}, text);
		return el("span", { className: "r-button r-disabled" }, id ? `${text}（未保存）` : text);
	};
	nav.append(navLink(ep.prevEpisodeId, "← 前の話"), el("a", {
		className: "r-button r-sub",
		href: tocUrl(ncode)
	}, "目次"), navLink(ep.nextEpisodeId, "次の話 →"));
	app.replaceChildren(topBar({
		href: tocUrl(ncode),
		text: "← 目次"
	}, workTitle), renderEpisode(document, ncode, workTitle, ep), nav);
	const jumping = location.hash.startsWith("#novel-lookup-jump=");
	start(window, {
		url: new URL(narouEpisodeUrl(ncode, episodeId)),
		adapters: [narouAdapter],
		store,
		navigate: (url) => {
			const u = new URL(url);
			const m = /^\/(n\d+[a-z]+)\/(\d+)\/?$/i.exec(u.pathname);
			if (m) location.assign(episodeUrl(m[1].toLowerCase(), String(Number(m[2]))) + u.hash);
		}
	});
	if (!jumping && pos?.episodeId === episodeId && pos.ratio > 0) requestAnimationFrame(() => window.scrollTo(0, pos.ratio * maxScroll()));
	rememberPosition(positions, workKey, episodeId, pos?.episodeId === episodeId ? pos.ratio : 0);
}
function maxScroll() {
	return Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
}
/** 読んだ位置を覚える（開いたとき、スクロールが止まったとき、ページを離れるとき） */
function rememberPosition(positions, workKey, episodeId, initial) {
	const save = (ratio) => void positions.put({
		workKey,
		episodeId,
		ratio,
		at: Date.now()
	}).catch(() => {});
	const current = () => {
		const max = maxScroll();
		return max > 0 ? Math.min(1, window.scrollY / max) : 0;
	};
	save(initial);
	let timer = 0;
	window.addEventListener("scroll", () => {
		clearTimeout(timer);
		timer = window.setTimeout(() => save(current()), 400);
	}, { passive: true });
	window.addEventListener("pagehide", () => save(current()));
}
async function main() {
	const [store, positions] = await Promise.all([openStore(indexedDB), openPositions(indexedDB)]);
	const q = new URLSearchParams(location.search);
	const work = q.get("work")?.toLowerCase() ?? "";
	const ep = q.get("ep") ?? "";
	if (NCODE.test(work) && /^\d+$/.test(ep)) await showEpisode(store, positions, work, String(Number(ep)));
	else if (NCODE.test(work)) await showToc(store, positions, work);
	else await showShelf(store, positions);
}
/**
* 手順11：公開したリーダー（GitHub Pages）では、電波がなくても開けるように、サービスワーカー（sw.js）を登録する。
* あわせて、取り込んだ話がブラウザに勝手に消されないように頼む（端末によっては、ホーム画面に追加したときだけ認められる）。
* 開発中（npm run reader）は sw.js がないので登録しない
*/
function setUpOffline() {
	if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch((e) => console.warn("[novel-reader] オフライン用の準備に失敗しました", e));
	navigator.storage?.persist?.().catch(() => {});
}
setUpOffline();
main().catch((e) => {
	console.error(e);
	app.replaceChildren(el("p", { className: "r-empty" }, `読み込みに失敗しました：${e instanceof Error ? e.message : String(e)}`));
});

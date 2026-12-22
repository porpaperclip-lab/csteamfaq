'use strict';

// Search functions are independent of the UI so they can be tested with Node.js.
const FAQSearch = (() => {
  const normalize = value => String(value ?? '').normalize('NFC').toLocaleLowerCase('th')
    .replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  const compact = value => normalize(value).replace(/\s/g, '');
  const aliases = new Map([
    ['เคม','เคลม'], ['มอไซค์','มอเตอร์ไซค์'], ['มอไซ','มอเตอร์ไซค์'],
    ['มอเตอร์ไซ','มอเตอร์ไซค์'], ['รพ','โรงพยาบาล'], ['ร พ','โรงพยาบาล'],
    ['พ ร บ','พรบ'], ['รถยนค์','รถยนต์']
  ]);
  function expandQuery(value) {
    const normalized = normalize(value);
    return aliases.get(normalized) ?? normalized.split(' ').map(term => aliases.get(term) ?? term).join(' ');
  }

  function prepare(categories, toText = html => html.replace(/<[^>]*>/g, ' ')) {
    return categories.flatMap(category => category.items.filter(item => !item.draft)
      .map(item => ({
        ...item, categoryId: category.id, categoryName: category.name,
        searchQuestion: normalize(item.question), searchKeywords: normalize(item.keywords),
        searchAnswer: normalize(toText(item.answerHtml))
      })));
  }

  // Minimum edit distance between a query and any substring of a field.
  // Matching short keywords approximately creates too much noise, so do it only
  // on queries of at least four characters and only in titles/keywords.
  function nearMatch(query, target) {
    if (query.length < 4 || query.length > 40 || !target) return false;
    const limit = query.length >= 9 ? 2 : 1;
    const a = Array.from(query), b = Array.from(target);
    let prev = Array(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
      const curr = [i];
      for (let j = 1; j <= b.length; j++) {
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (a[i-1] === b[j-1] ? 0 : 1));
      }
      prev = curr;
    }
    return Math.min(...prev) <= limit;
  }

  function fieldScore(record, q, allowFuzzy) {
    const matches = value => value.includes(q) || (q.length >= 2 && compact(value).includes(compact(q)));
    if (matches(record.searchQuestion)) return record.searchQuestion === q ? 150 : 100;
    if (matches(record.searchKeywords)) return 75;
    if (matches(record.searchAnswer)) return 35;
    if (allowFuzzy && nearMatch(q, record.searchQuestion)) return 14;
    if (allowFuzzy && nearMatch(q, record.searchKeywords)) return 10;
    return 0;
  }

  function search(records, query) {
    const q = expandQuery(query);
    if (!q) return [];
    const terms = q.split(' ');
    const exact = [], fuzzy = [];
    records.forEach((record, index) => {
      const phrase = fieldScore(record, q, false);
      const scores = terms.map(term => fieldScore(record, term, false));
      if (phrase || scores.every(Boolean)) {
        exact.push({record, index, score: phrase * 2 + scores.reduce((sum, x) => sum + x, 0) / terms.length});
        return;
      }
      const approximate = terms.map(term => fieldScore(record, term, true));
      if (approximate.every(Boolean)) {
        fuzzy.push({record, index, score: approximate.reduce((sum, x) => sum + x, 0) / terms.length});
      }
    });
    const rank = list => list.sort((a,b) => b.score - a.score || a.index - b.index).map(x => x.record);
    // Prefer precise matches; show approximate matches only when no exact result exists.
    return rank(exact.length ? exact : fuzzy);
  }

  function validate(data) {
    if (!data || !Array.isArray(data.categories) || !data.categories.length) throw new Error('ไม่พบหมวดหมู่ในไฟล์ FAQ');
    const ids = new Set();
    for (const category of data.categories) {
      if (!category.id || ids.has(category.id) || !category.name || !Array.isArray(category.items)) throw new Error('โครงสร้างหมวดหมู่ไม่ถูกต้อง');
      ids.add(category.id);
      for (const item of category.items) {
        if (!item.id || ids.has(item.id) || typeof item.question !== 'string' || !item.question.trim() || typeof item.answerHtml !== 'string' || typeof item.keywords !== 'string') throw new Error('โครงสร้างรายการ FAQ ไม่ถูกต้อง');
        ids.add(item.id);
      }
    }
    return data.categories;
  }
  return {normalize, prepare, search, nearMatch, validate};
})();

if (typeof module !== 'undefined' && module.exports) module.exports = FAQSearch;

if (typeof document !== 'undefined') {
  const el = id => document.getElementById(id);
  const ui = {
    input:el('searchInput'), clear:el('clearSearch'), nav:el('categoryNav'),
    total:el('totalCount'), title:el('resultsTitle'), count:el('resultsCount'),
    list:el('faqList'), message:el('message')
  };
  const state = {categories:[], records:[], active:'', query:'', buttons:new Map()};
  const number = new Intl.NumberFormat('th-TH');
  const allowedTags = new Set(['P','BR','B','STRONG','I','EM','U','SPAN','UL','OL','LI']);

  // Whitelist the original FAQ formatting. Never inject raw JSON HTML directly.
  function safeAnswer(source) {
    const parsed = new DOMParser().parseFromString(source, 'text/html');
    const result = document.createDocumentFragment();
    function copy(node, parent) {
      if (node.nodeType === Node.TEXT_NODE) {parent.append(document.createTextNode(node.textContent));return;}
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (!allowedTags.has(node.tagName)) {
        if (!['SCRIPT','STYLE','IFRAME','OBJECT','EMBED','TEMPLATE'].includes(node.tagName)) {
          for (const child of node.childNodes) copy(child,parent);
        }
        return;
      }
      const safe = document.createElement(node.tagName.toLowerCase());
      if (node.tagName === 'SPAN' && node.classList.contains('text-red-500')) safe.className = 'text-red-500';
      for (const child of node.childNodes) copy(child,safe);
      parent.append(safe);
    }
    for (const child of parsed.body.childNodes) copy(child,result);
    return result;
  }

  function answerText(source) {
    const container = document.createElement('div');
    container.append(safeAnswer(source));
    container.querySelectorAll('br').forEach(br => br.replaceWith(document.createTextNode(' ')));
    return container.textContent;
  }
  function setMessage(title, description = '') {
    ui.message.replaceChildren();
    ui.message.hidden = !title;
    if (title) {
      const heading = document.createElement('strong');
      heading.textContent = title;
      ui.message.append(heading);
      if (description) ui.message.append(document.createTextNode(description));
    }
  }
  function createQuestion(item, searching) {
    const details = document.createElement('details');
    details.className = 'faq-item';
    details.id = item.id;
    const summary = document.createElement('summary');
    const question = document.createElement('span');
    question.className = 'question-content';
    if (searching) {
      const category = document.createElement('span');
      category.className = 'question-category';
      category.textContent = item.categoryName;
      question.append(category);
    }
    question.append(document.createTextNode(item.question));
    const chevron = document.createElement('span');
    chevron.className = 'chevron';
    chevron.setAttribute('aria-hidden','true');
    summary.append(question,chevron);
    const answer = document.createElement('div');
    answer.className = 'faq-answer';
    answer.append(safeAnswer(item.answerHtml));
    details.append(summary,answer);
    return details;
  }
  function renderCategories() {
    const fragment = document.createDocumentFragment();
    for (const category of state.categories) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'category';
      button.dataset.category = category.id;
      button.setAttribute('aria-pressed','false');
      const count = document.createElement('span');
      count.className = 'category-count';
      count.textContent = number.format(category.items.filter(x => !x.draft).length);
      button.append(document.createTextNode(category.name),count);
      button.addEventListener('click', () => {
        state.active = category.id;
        state.query = '';
        ui.input.value = '';
        render();
      });
      state.buttons.set(category.id,button);
      fragment.append(button);
    }
    ui.nav.replaceChildren(fragment);
  }
  function render() {
    const searching = Boolean(state.query.trim());
    const category = state.categories.find(category => category.id === state.active);
    const matches = searching ? FAQSearch.search(state.records,state.query) : state.records.filter(item => item.categoryId === state.active);
    for (const [id,button] of state.buttons) button.setAttribute('aria-pressed',String(!searching && id === state.active));
    ui.title.textContent = searching ? 'ผลการค้นหาทุกหมวดหมู่' : category.name;
    ui.count.textContent = number.format(matches.length) + ' คำถาม';
    ui.clear.hidden = !searching;
    ui.list.replaceChildren();
    const fragment = document.createDocumentFragment();
    for (const item of matches) fragment.append(createQuestion(item,searching));
    ui.list.append(fragment);
    if (matches.length) setMessage('');
    else if (searching) setMessage('ไม่พบคำถามที่ตรงกับคำค้นหา','ลองใช้คำสั้นลงหรือเปลี่ยนคีย์เวิร์ด');
    else setMessage('ยังไม่มีข้อมูลในหมวดหมู่นี้','จะมีรายการคำถามแสดงที่นี่เมื่อเพิ่มข้อมูลแล้ว');
  }
  function updateQuery() {state.query = ui.input.value; render();}
  ui.input.addEventListener('input',updateQuery);
  ui.input.addEventListener('keydown',e => {
    if (e.key === 'Escape' && ui.input.value) {ui.input.value=''; updateQuery();}
  });
  ui.clear.addEventListener('click',() => {ui.input.value='';updateQuery();ui.input.focus();});

  async function initialize() {
    try {
      const response = await fetch('faq-data.json');
      if (!response.ok) throw new Error('โหลดข้อมูล FAQ ไม่สำเร็จ');
      state.categories = FAQSearch.validate(await response.json());
      state.records = FAQSearch.prepare(state.categories,answerText);
      state.active = state.categories[0].id;
      ui.total.textContent = number.format(state.categories.length)+' หมวดหมู่ · '+number.format(state.records.length)+' คำถาม';
      ui.input.disabled = false;
      renderCategories();
      render();
    } catch (error) {
      ui.title.textContent = 'ไม่สามารถโหลดข้อมูล FAQ';
      setMessage('ไม่สามารถโหลดข้อมูลได้',location.protocol === 'file:' ? 'กรุณาเปิดผ่าน Local Server หรือ GitHub Pages แทนการดับเบิลคลิกไฟล์ HTML' : 'ตรวจสอบว่า faq-data.json อยู่ในโฟลเดอร์เดียวกับ index.html แล้วลองรีเฟรชหน้าเว็บ');
      console.error('FAQ initialization:',error);
    } finally {ui.list.setAttribute('aria-busy','false');}
  }
  initialize();
}

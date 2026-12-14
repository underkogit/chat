// ==UserScript==
// @name         Duck.ai: мульти-ИИ оркестратор
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  Отправляет один вопрос сразу нескольким ИИ-моделям Duck.ai (вкладкам) и собирает их ответы
// @author       You
// @match        https://duck.ai/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=duck.ai
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function() {
    'use strict';

    // ===== Селекторы (из сохранённой вёрстки web/...html) =====
    const SEL_CHAT_INPUT = '[data-testid="duckai-chat-input"]';
    const SEL_TEXTAREA  = 'textarea[name="user-prompt"]';
    const SEL_SEND_BTN  = 'button[type="submit"][aria-label="Отправить"]';
    const SEL_FORM      = 'form[data-chat-footer="true"]';
    const SEL_MAIN      = 'main';

    // ===== Шина сообщений через localStorage =====
    // Все вкладки duck.ai одного origin => общий localStorage.
    // Событие 'storage' срабатывает в ДРУГИХ вкладках при записи.
    const BUS = {
        jobsKey:    'tm_duckai_jobs',      // [{id, text, createdAt}] — очереди задач
        resultsKey: 'tm_duckai_results',   // {jobId: [{tab, text, ts}]} — ответы
        tabsKey:    'tm_duckai_tabs'       // {tabId: {ts}} — живые вкладки
    };

    const TAB_ID = 'tab-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);

    function busRead(key, def) {
        try { return JSON.parse(localStorage.getItem(key)) || def; }
        catch { return def; }
    }
    function busWrite(key, val) {
        localStorage.setItem(key, JSON.stringify(val));
    }

    console.log('[multi-ai] Скрипт запущен, tabId=' + TAB_ID + ', ' + location.href);

    // Регистрация этой вкладки как воркера
    function registerTab() {
        const tabs = busRead(BUS.tabsKey, {});
        tabs[TAB_ID] = Date.now();
        // чистим "уснувшие" вкладки (старше 10 минут)
        const now = Date.now();
        for (const id in tabs) if (now - tabs[id] > 10 * 60 * 1000) delete tabs[id];
        busWrite(BUS.tabsKey, tabs);
    }
    registerTab();
    setInterval(registerTab, 60 * 1000); // heartbeat

    // ===== Отправка текста в чат этой вкладки =====
    function sendToAI(text) {
        const textarea = document.querySelector(SEL_TEXTAREA);
        if (!textarea) return false;

        const nativeSetter = Object.getOwnPropertyDescriptor(
            window.HTMLTextAreaElement.prototype, 'value').set;
        nativeSetter.call(textarea, text);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));

        setTimeout(() => {
            const btn = document.querySelector(SEL_SEND_BTN);
            if (btn && !btn.disabled) btn.click();
            else {
                const form = document.querySelector(SEL_FORM);
                if (form) form.requestSubmit();
            }
        }, 150);
        return true;
    }
    window.sendToAI = sendToAI;

    // ===== Захват ответа модели =====
    // Точный селектор блока сообщения в сохранённой вёрстке не встречается
    // (чат был пустой), поэтому используем эвристику: снимок main до отправки,
    // ждём стабилизацию DOM (нет изменений 4 сек) и берём прирост текста.
    function captureAnswer(jobId, baseText) {
        const main = document.querySelector(SEL_MAIN) || document.body;
        let stable = 0;
        let lastLen = main.innerText.length;

        const timer = setInterval(() => {
            const cur = main.innerText;
            if (cur.length === lastLen) {
                stable++;
                if (stable >= 4) { // ~4 сек без изменений => ответ дописан
                    clearInterval(timer);
                    const answer = cur.length > baseText.length
                        ? cur.slice(baseText.length)
                        : cur;
                    const results = busRead(BUS.resultsKey, {});
                    if (!results[jobId]) results[jobId] = [];
                    results[jobId].push({ tab: TAB_ID, text: answer.trim().slice(0, 8000), ts: Date.now() });
                    busWrite(BUS.resultsKey, results);
                }
            } else {
                stable = 0;
                lastLen = cur.length;
            }
        }, 1000);

        // страховка: если ответ так и не появился — 3 минуты
        setTimeout(() => clearInterval(timer), 3 * 60 * 1000);
    }

    // ===== Воркер: слушаем новые задачи из других вкладок =====
    function onStorage(e) {
        if (e.key !== BUS.jobsKey) return;
        const jobs = busRead(BUS.jobsKey, []);
        const baseText = (document.querySelector(SEL_MAIN) || document.body).innerText.length;

        for (const job of jobs) {
            if (job.done || job.text === undefined) continue;
            // выполняем только задачи, созданные НЕ этой вкладкой
            if (job.from === TAB_ID) continue;
            job.done = true;
            busWrite(BUS.jobsKey, jobs);

            const ok = sendToAI(job.text);
            if (ok) captureAnswer(job.id, baseText);
            else console.warn('[multi-ai] не удалось отправить задачу', job.id);
        }
    }
    window.addEventListener('storage', onStorage);

    // ===== Контроллер: UI для рассылки вопроса всем вкладкам =====
    function broadcast(text) {
        const jobId = 'job-' + Date.now();
        const jobs = busRead(BUS.jobsKey, []);
        jobs.push({ id: jobId, from: TAB_ID, text, createdAt: Date.now() });
        busWrite(BUS.jobsKey, jobs);
        showResultsPanel(jobId, text);
    }

    function showResultsPanel(jobId, question) {
        let panel = document.getElementById('tm-ai-panel');
        if (!panel) {
            panel = document.createElement('div');
            panel.id = 'tm-ai-panel';
            panel.style.cssText = 'position:fixed; bottom:12px; right:12px; z-index:9999;' +
                'max-width:420px; max-height:60vh; overflow:auto; background:#1b1b1b;' +
                'color:#eee; border:1px solid #444; border-radius:10px; padding:12px;' +
                'font-size:13px; box-shadow:0 4px 16px rgba(0,0,0,.5);';
            document.body.appendChild(panel);
        }
        panel.innerHTML = '<b>Вопрос:</b> ' + escapeHtml(question.slice(0, 200)) +
            '<div id="tm-ai-results">Ожидание ответов...</div>';

        const poll = setInterval(() => {
            const results = busRead(BUS.resultsKey, {})[jobId] || [];
            const box = document.getElementById('tm-ai-results');
            if (!box) { clearInterval(poll); return; }
            box.innerHTML = results.map(r =>
                '<div style="margin:8px 0;border-top:1px solid #333;padding-top:8px">' +
                '<b>' + escapeHtml(r.tab) + ':</b><br>' + escapeHtml(r.text) + '</div>'
            ).join('') || 'Пока нет ответов...';
            if (results.length >= Object.keys(busRead(BUS.tabsKey, {})).length - 1)
                clearInterval(poll);
        }, 1500);
        setTimeout(() => clearInterval(poll), 5 * 60 * 1000);
    }

    function escapeHtml(s) {
        return s.replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
    }

    // ===== Кнопка «Спросить всех ИИ» =====
    function addControllerButton() {
        if (document.getElementById('tm-ai-broadcast-btn')) return;

        const btn = document.createElement('button');
        btn.id = 'tm-ai-broadcast-btn';
        btn.textContent = 'Спросить всех ИИ';
        btn.title = 'Отправить вопрос во все вкладки Duck.ai с разными моделями';
        btn.style.cssText = 'position:fixed; bottom:12px; left:12px; z-index:9999;' +
            'padding:8px 14px; background:#2c6e49; color:#fff; border:none;' +
            'border-radius:8px; cursor:pointer; font-size:13px;';

        btn.addEventListener('click', () => {
            const text = window.prompt('Вопрос для всех ИИ-моделей:');
            if (text) broadcast(text);
        });

        document.body.appendChild(btn);
    }

    const observer = new MutationObserver(addControllerButton);
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('load', () => setTimeout(addControllerButton, 500));
})();

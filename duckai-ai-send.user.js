// ==UserScript==
// @name         Duck.ai: отправка текста ИИ
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  Вставляет текст в поле ввода Duck.ai и отправляет его
// @author       You
// @match        https://duck.ai/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=duck.ai
// @grant        GM_xmlhttpRequest
// @run-at       document-idle
// ==/UserScript==

(function() {
    'use strict';

    // --- Селекторы элементов (найдены в сохранённой вёрстке Duck.ai) ---
    const SEL_CHAT_INPUT = '[data-testid="duckai-chat-input"]';       // контейнер поля ввода
    const SEL_TEXTAREA  = 'textarea[name="user-prompt"]';             // само поле ввода
    const SEL_SEND_BTN  = 'button[type="submit"][aria-label="Отправить"]'; // кнопка отправки

    /**
     * Вставляет текст в чат Duck.ai и отправляет его.
     * @param {string} text - текст сообщения
     */
    function sendToAI(text) {
        const inputContainer = document.querySelector(SEL_CHAT_INPUT);
        if (!inputContainer) {
            console.warn('[duck-ai] Поле ввода не найдено, повторю через 1 сек...');
            setTimeout(() => sendToAI(text), 1000);
            return;
        }

        const textarea = inputContainer.querySelector(SEL_TEXTAREA)
            || document.querySelector(SEL_TEXTAREA);
        if (!textarea) {
            console.warn('[duck-ai] textarea[name="user-prompt"] не найден');
            return;
        }

        // React контролирует значение поля, поэтому используем нативный сеттер
        // и событие input, чтобы состояние приложения обновилось.
        const nativeSetter = Object.getOwnPropertyDescriptor(
            window.HTMLTextAreaElement.prototype, 'value'
        ).set;
        nativeSetter.call(textarea, text);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));

        // Кнопка "Отправить" становится активной после ввода текста.
        // Даём React Moment времени на перерисовку, затем отправляем.
        setTimeout(() => {
            const sendBtn = document.querySelector(SEL_SEND_BTN);
            if (sendBtn && !sendBtn.disabled) {
                sendBtn.click();
            } else {
                // Запасной вариант: сабмит формы
                const form = document.querySelector('form[data-chat-footer="true"]');
                if (form) form.requestSubmit();
            }
        }, 100);
    }

    // Глобальная функция — можно вызывать из консоли Tampermonkey:
    // sendToAI('Привет!')
    window.sendToAI = sendToAI;

    // --- Кнопка в интерфейсе страницы ---
    function addButton() {
        const container = document.querySelector(SEL_CHAT_INPUT);
        if (!container || document.getElementById('tamper-ai-btn')) return;

        const btn = document.createElement('button');
        btn.id = 'tamper-ai-btn';
        btn.textContent = 'Отправить ИИ';
        btn.title = 'Отправить заготовленный текст в Duck.ai';
        btn.style.cssText = 'position:absolute; top:-36px; right:8px; z-index:9999;' +
            'padding:6px 12px; background:#2c6e49; color:#fff; border:none;' +
            'border-radius:6px; cursor:pointer; font-size:13px;';

        const containerRect = container.getBoundingClientRect();
        btn.style.top = containerRect.top - 36 + 'px';
        btn.style.left = containerRect.right - 150 + 'px';
        btn.style.position = 'fixed';

        btn.addEventListener('click', () => {
            // Замените этот текст на свой по необходимости
            sendToAI('Расскажи подробную инструкцию по шагам.');
        });

        document.body.appendChild(btn);
    }

    // Ждём появления интерфейса и добавляем кнопку
    const observer = new MutationObserver(() => addButton());
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('load', () => setTimeout(addButton, 500));

    // ===== Мост с curl: локальный сервер duckai-bridge.py =====
    // Запуск сервера:  python duckai-bridge.py  (127.0.0.1:8765)
    // Запрос из терминала:
    //   curl -s -X POST http://127.0.0.1:8765/ask -H "Content-Type: application/json" -d "{\"text\":\"Ваш вопрос\"}"
    const BRIDGE_URL = 'http://127.0.0.1:8765';
    const processedJobs = new Set(); // не обрабатывать задачу дважды

    function bridgePost(path, payload) {
        GM_xmlhttpRequest({
            method: 'POST',
            url: BRIDGE_URL + path,
            data: JSON.stringify(payload),
            headers: { 'Content-Type': 'application/json' },
            onload:  r => console.log('[bridge] ' + path + ' -> ' + r.status),
            onerror: e => console.warn('[bridge] ошибка ' + path, e)
        });
    }

    // --- Вычленение ответа из текста страницы ---
    // После вопроса страница показывает: «Duck.ai сказал» → имя модели →
    // текст ответа → служебные строки («Перейти к последнему ответу»,
    // «Инструменты», дисклеймер про конфиденциальность).
    // Маркеры вынесены в константы: если интерфейс Duck.ai изменится —
    // обновить здесь.
    const MARK_START = 'Duck.ai сказал';
    const MARK_ENDS  = ['Перейти к последнему ответу', 'Инструменты',
                        'Все чаты конфиденциальны'];

    /**
     * Из текста страницы возвращает только ответ модели:
     * после маркера «Duck.ai сказал», до первой служебной строки,
     * отбрасывая имя модели (первая непустая строка).
     */
    function extractAnswer(fullText) {
        const i = fullText.lastIndexOf(MARK_START);
        if (i === -1) return null; // ответ ещё не появился

        let rest = fullText.slice(i + MARK_START.length);
        let cut = rest.length;
        for (const m of MARK_ENDS) {
            const j = rest.indexOf(m);
            if (j !== -1 && j < cut) cut = j;
        }
        rest = rest.slice(0, cut).trim();

        const lines = rest.split('\n');
        while (lines.length && !lines[0].trim()) lines.shift();
        if (lines.length > 1) lines.shift(); // строка с именем модели
        return lines.join('\n').trim();
    }

    /**
     * Реактивный захват ответа (без опроса текста по таймеру):
     *  - MutationObserver следит за DOM чата и сбрасывает таймер «тишины»
     *    при каждом изменении;
     *  - если 1.5 сек мутаций не было И ответ уже появился — отдаём его;
     *  - дополнительный признак конца генерации: кнопка «Отправить»
     *    снова стала активной (disabled=false);
     *  - общая страховка — 110 сек.
     */
    function captureAndReport(jobId) {
        const main = document.querySelector('main') || document.body;
        let done = false;
        let quietTimer = null;

        function finish(answer) {
            if (done) return;
            done = true;
            observer.disconnect();
            clearInterval(btnWatcher);
            bridgePost('/result', { id: jobId, answer: answer.slice(0, 8000) });
            console.log('[bridge] ответ отправлен для задачи ' + jobId);
        }

        function tryFinish() {
            const answer = extractAnswer(main.innerText);
            if (answer !== null) finish(answer);
        }

        const observer = new MutationObserver(() => {
            clearTimeout(quietTimer);
            quietTimer = setTimeout(tryFinish, 1500); // 1.5 сек тишины в DOM
        });
        observer.observe(main, { childList: true, subtree: true, characterData: true });

        // Кнопка «Отправить» снова активна => модель закончила ответ
        const btnWatcher = setInterval(() => {
            const btn = document.querySelector(SEL_SEND_BTN);
            if (done) { clearInterval(btnWatcher); return; }
            if (btn && !btn.disabled) tryFinish();
        }, 300);

        // Страховка: мост ждёт ответ максимум 120 сек (timeout по умолчанию).
        // Если маркеры устарели (интерфейс Duck.ai изменился) — возвращаем
        // «хвост» текста страницы с пометкой, чтобы вызывающая сторона
        // увидела новые формулировки и могла обновить MARK_START/MARK_ENDS.
        setTimeout(() => {
            if (done) return;
            observer.disconnect();
            clearInterval(btnWatcher);
            tryFinish();
            if (!done) {
                const tail = main.innerText.slice(-3000);
                finish('[capture-fallback: маркеры не найдены, сырой хвост страницы]\n' + tail);
                console.warn('[bridge] захват по маркерам не сработал — ' +
                    'возможно, интерфейс Duck.ai изменился');
            }
        }, 110 * 1000);
    }

    function bridgePoll() {
        GM_xmlhttpRequest({
            method: 'GET',
            url: BRIDGE_URL + '/poll',
            onload: r => {
                let jobs;
                try { jobs = JSON.parse(r.responseText).jobs; }
                catch { return; }
                for (const job of jobs || []) {
                    if (processedJobs.has(job.id)) continue;
                    processedJobs.add(job.id);
                    console.log('[bridge] получена задача ' + job.id);
                    sendToAI(job.text);
                    setTimeout(() => captureAndReport(job.id), 500);
                }
            },
            // сервер не запущен — молча пропускаем (ошибка каждые 3 сек)
            onerror: () => {}
        });
    }

    setInterval(bridgePoll, 1000); // опрос моста раз в секунду
    console.log('[duck-ai] Мост с curl включён: ' + BRIDGE_URL);
})();

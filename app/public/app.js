(function () {
  'use strict';

  var MAX_NAME = 30;
  var REQUEST_TIMEOUT_MS = 70000;

  var MSG_ERROR = 'משהו השתבש, נסו שוב בעוד רגע';
  var MSG_RATE = 'שלחתם הרבה הודעות, נסו שוב בעוד דקה';
  var MSG_WAIT = 'הנציג כותב…';

  function $(id) { return document.getElementById(id); }

  var startSection = $('start');
  var startForm = $('startForm');
  var nameInput = $('nameInput');
  var chatSection = $('chat');
  var messagesEl = $('messages');
  var sendForm = $('sendForm');
  var msgInput = $('msgInput');
  var sendBtn = $('sendBtn');
  var newChatBtn = $('newChat');

  // מצב השיחה נשמר רק בזיכרון הדף. רענון הדף פותח שיחה חדשה.
  var state = { name: '', conversationId: '', busy: false };

  // מזהה אקראי של 32 תווים, שאי אפשר לנחש.
  function newConversationId() {
    var bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.prototype.map.call(bytes, function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
  }

  function addMessage(kind, text, category) {
    var wrap = document.createElement('div');
    wrap.className = 'msg ' + kind;
    var bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = text; // textContent בלבד: בלי הזרקת HTML מהתשובה
    wrap.appendChild(bubble);
    if (category) {
      var chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = category;
      wrap.appendChild(chip);
    }
    messagesEl.appendChild(wrap);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return wrap;
  }

  function setBusy(busy) {
    state.busy = busy;
    sendBtn.disabled = busy;
  }

  function sendMessage(text) {
    var conversationId = state.conversationId;
    addMessage('user', text);
    var typing = addMessage('typing', MSG_WAIT);
    setBusy(true);

    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, REQUEST_TIMEOUT_MS);

    function stillCurrent() { return state.conversationId === conversationId; }

    fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId: conversationId,
        message: text,
        customerName: state.name
      }),
      signal: controller.signal
    })
      .then(function (res) {
        if (res.status === 429) { return { rate: true }; }
        if (!res.ok) { throw new Error('bad status'); }
        return res.json();
      })
      .then(function (data) {
        if (!stillCurrent()) { return; }
        typing.remove();
        if (data && data.rate) { addMessage('error', MSG_RATE); return; }
        if (!data || typeof data.reply !== 'string') { throw new Error('bad data'); }
        addMessage('bot', data.reply, data.category);
      })
      .catch(function () {
        if (!stillCurrent()) { return; }
        typing.remove();
        addMessage('error', MSG_ERROR);
      })
      .then(function () {
        clearTimeout(timer);
        if (stillCurrent()) {
          setBusy(false);
          msgInput.focus();
        }
      });
  }

  function showStart() {
    state = { name: '', conversationId: '', busy: false };
    messagesEl.textContent = '';
    msgInput.value = '';
    nameInput.value = '';
    sendBtn.disabled = false;
    chatSection.hidden = true;
    newChatBtn.hidden = true;
    startSection.hidden = false;
    nameInput.focus();
  }

  startForm.addEventListener('submit', function (event) {
    event.preventDefault();
    var name = nameInput.value.trim().slice(0, MAX_NAME);
    if (!name) { nameInput.focus(); return; }
    state.name = name;
    state.conversationId = newConversationId();
    startSection.hidden = true;
    chatSection.hidden = false;
    newChatBtn.hidden = false;
    addMessage('bot', 'היי ' + name + ', אני הנציג הווירטואלי של כלבו 24. איך אפשר לעזור?');
    msgInput.focus();
  });

  sendForm.addEventListener('submit', function (event) {
    event.preventDefault();
    if (state.busy) { return; }
    var text = msgInput.value.trim();
    if (!text) { return; }
    msgInput.value = '';
    sendMessage(text);
  });

  newChatBtn.addEventListener('click', showStart);

  nameInput.focus();
})();

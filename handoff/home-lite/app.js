/*
 * Home for old browsers. Plain ES5 on purpose: an Android 7 WebView
 * (Chrome 52) has no async/await, no modules and no CSS grid, so this file
 * is served as written, with no build step. Session: the httpOnly refresh
 * cookie; the access token lives in memory only.
 */
(function () {
  'use strict';

  var POLL_MS = 10000;
  var QR_POLL_MS = 2000;
  var ARM_MS = 6000;

  var app = document.getElementById('app');
  var accessToken = null;
  var refreshWaiters = null;
  var dashboard = null;
  var devicesById = {};
  var armed = null;
  var busy = {};
  var pollTimer = null;
  var qrTimer = null;
  var qrGeneration = 0;
  var toastTimer = null;
  var clockTimer = null;
  var lastView = null;
  var openRoom = null;

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function send(method, url, body, done) {
    var xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    xhr.setRequestHeader('Accept', 'application/json');
    if (body !== undefined) xhr.setRequestHeader('Content-Type', 'application/json');
    if (accessToken) xhr.setRequestHeader('Authorization', 'Bearer ' + accessToken);
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      var json = null;
      try {
        json = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch (parseError) {
        json = null;
        if (window.console) window.console.warn('Home: unreadable reply from ' + url, parseError);
      }
      done(xhr.status, json);
    };
    xhr.send(body === undefined ? null : JSON.stringify(body));
  }

  /** One refresh at a time: the server rotates the refresh token, and two at once would look like reuse. */
  function refreshSession(done) {
    if (refreshWaiters) {
      refreshWaiters.push(done);
      return;
    }
    refreshWaiters = [done];
    accessToken = null;
    send('POST', '/api/auth/refresh', {}, function (status, json) {
      var ok = status === 200 && json && json.access_token;
      if (ok) accessToken = json.access_token;
      var waiters = refreshWaiters;
      refreshWaiters = null;
      for (var i = 0; i < waiters.length; i++)
        waiters[i](ok ? 'ok' : status === 401 ? 'signed-out' : 'offline');
    });
  }

  function api(method, url, body, done) {
    send(method, url, body, function (status, json) {
      if (status !== 401) return done(status, json);
      refreshSession(function (outcome) {
        if (outcome === 'signed-out') return showSignIn();
        if (outcome !== 'ok') return done(0, null);
        send(method, url, body, function (retryStatus, retryJson) {
          if (retryStatus === 401) return showSignIn();
          done(retryStatus, retryJson);
        });
      });
    });
  }

  function stopTimers() {
    if (pollTimer) clearTimeout(pollTimer);
    if (qrTimer) clearTimeout(qrTimer);
    if (clockTimer) clearInterval(clockTimer);
    pollTimer = null;
    qrTimer = null;
    clockTimer = null;
    qrGeneration++;
  }

  function toast(text) {
    var el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.className = 'toast';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.style.display = 'block';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.style.display = 'none';
    }, 3500);
  }

  // ----- Sign in with a QR code -----

  function showSignIn() {
    stopTimers();
    accessToken = null;
    dashboard = null;
    var generation = qrGeneration;
    app.innerHTML =
      '<div class="signin"><h1>Sign in to Home</h1><p class="caption">Starting…</p></div>';
    send('POST', '/api/auth/qr/start', {}, function (status, start) {
      if (generation !== qrGeneration) return;
      if (status !== 200 || !start || !start.requestId) {
        return signInMessage('Could not start sign-in. Trying again…', 10000);
      }
      var origin = location.protocol + '//' + location.host;
      send(
        'POST',
        '/api/home-lite/qr',
        { origin: origin, requestId: start.requestId },
        function (qrStatus, qr) {
          if (generation !== qrGeneration) return;
          if (qrStatus !== 200 || !qr || !qr.svg)
            return signInMessage('Could not draw the code. Trying again…', 10000);
          app.innerHTML =
            '<div class="signin">' +
            '<h1>Sign in to Home</h1>' +
            '<p class="caption">Scan with a phone that is signed in to Maple, then pick this number.</p>' +
            '<div class="qr">' +
            qr.svg +
            '</div>' +
            '<div class="match">' +
            escapeHtml(start.matchCode) +
            '</div>' +
            '</div>';
          pollSignIn(generation, start);
        }
      );
    });
  }

  function signInMessage(text, retryMs) {
    app.innerHTML =
      '<div class="signin"><h1>Sign in to Home</h1><p class="caption">' +
      escapeHtml(text) +
      '</p></div>';
    var generation = qrGeneration;
    qrTimer = setTimeout(function () {
      if (generation === qrGeneration) showSignIn();
    }, retryMs);
  }

  function pollSignIn(generation, start) {
    qrTimer = setTimeout(function () {
      if (generation !== qrGeneration) return;
      send(
        'POST',
        '/api/auth/qr/poll',
        { requestId: start.requestId, pollSecret: start.pollSecret },
        function (status, json) {
          if (generation !== qrGeneration) return;
          if (status === 200 && json && json.status === 'approved' && json.access_token) {
            accessToken = json.access_token;
            return showHome();
          }
          var expired = start.expiresAt && Date.parse(start.expiresAt) <= Date.now();
          if (
            status === 404 ||
            status === 410 ||
            expired ||
            (json && (json.status === 'expired' || json.status === 'denied'))
          ) {
            return showSignIn();
          }
          pollSignIn(generation, start);
        }
      );
    }, QR_POLL_MS);
  }

  // ----- Home -----

  function showHome() {
    stopTimers();
    app.innerHTML = '<p class="status">Loading Home…</p>';
    openRoom = null;
    clockTimer = setInterval(updateClock, 15000);
    loadHome();
  }

  function scheduleLoad(ms) {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(loadHome, ms);
  }

  function loadHome() {
    api('GET', '/api/home', undefined, function (status, json) {
      if (status === 403) {
        app.innerHTML = '<p class="status">This account can’t open Home.</p>';
        return;
      }
      if (status === 200 && json) {
        dashboard = json.dashboard;
        render(json);
      } else if (!dashboard) {
        app.innerHTML = '<p class="status">Can’t reach the server. Trying again…</p>';
      }
      scheduleLoad(POLL_MS);
    });
  }

  var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var MONTHS = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];

  var ICONS = {
    lock: '<path d="M7 11V8a5 5 0 0 1 10 0v3"/><rect x="5" y="11" width="14" height="10" rx="2"/>',
    bolt: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
    bulb: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.8.8 1 1.6 1 2.5h6c0-.9.2-1.7 1-2.5A6 6 0 0 0 12 3z"/>',
    room: '<rect x="4" y="4" width="16" height="16" rx="1"/><path d="M4 12h8V4"/>',
    shield: '<path d="M12 3 5 6v5c0 4.5 3 8.5 7 10 4-1.5 7-5.5 7-10V6z"/>',
    grid: '<rect x="4" y="4" width="16" height="16" rx="1"/><path d="M12 4v16M4 12h16"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    play: '<path d="M8 5v14l11-7z" fill="currentColor" stroke="none"/>',
    pause: '<path d="M9 5v14M15 5v14"/>',
  };

  var FACT_ICON = { secure: 'lock', lights: 'bulb', rooms: 'room', alarm: 'shield', devices: 'grid' };

  function icon(name) {
    return (
      '<svg class="ic" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"' +
      ' stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      (ICONS[name] || '') +
      '</svg>'
    );
  }

  function two(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function clockText() {
    var now = new Date();
    return now.getHours() + ':' + two(now.getMinutes());
  }

  function dateText() {
    var now = new Date();
    return DAYS[now.getDay()] + ' ' + now.getDate() + ' ' + MONTHS[now.getMonth()] + ' · ' + clockText();
  }

  function greeting() {
    var hour = new Date().getHours();
    if (hour < 5) return 'Good night';
    if (hour < 12) return 'Good morning';
    if (hour < 18) return 'Good afternoon';
    return 'Good evening';
  }

  function timeOf(seconds) {
    var at = new Date(seconds * 1000);
    return at.getHours() + ':' + two(at.getMinutes());
  }

  function updateClock() {
    var el = document.getElementById('clock');
    if (el) el.textContent = dateText();
  }

  function deviceRoom(entityId) {
    var device = devicesById[entityId];
    return device ? device.room : null;
  }

  function render(view) {
    lastView = view;
    var board = view.dashboard;
    if (!board) {
      openRoom = null;
      app.innerHTML =
        '<p class="status">' +
        (view.connection && view.connection.connected === false
          ? 'Home Assistant isn’t connected. Connect it in Maple’s Settings.'
          : 'No devices yet.') +
        '</p>';
      return;
    }
    devicesById = {};
    for (var d = 0; d < board.devices.length; d++) devicesById[board.devices[d].entityId] = board.devices[d];
    var rooms = board.allRooms && board.allRooms.length ? board.allRooms : board.rooms;
    var room = null;
    for (var r = 0; openRoom && r < rooms.length; r++) if (rooms[r].name === openRoom) room = rooms[r];
    if (openRoom && !room) openRoom = null;
    app.innerHTML = room ? roomView(board, room) : homeView(board, rooms);
  }

  function homeView(board, rooms) {
    var html =
      '<header class="hd"><h1 class="title">Home</h1><span class="date" id="clock">' +
      escapeHtml(dateText()) +
      '</span></header>';
    html += '<div class="hh"><div class="hl">';
    html +=
      '<div class="greet">' +
      escapeHtml(greeting() + (board.homeName ? ' · ' + board.homeName : '')) +
      '</div>';
    html += bigNumber(board.big);
    html += facts(board.facts);
    html += exception(board.exception);
    html += '</div>';
    if (board.tiles && board.tiles.length) {
      html += '<div class="tiles">';
      for (var t = 0; t < board.tiles.length; t++) html += tile(board.tiles[t]);
      html += '</div>';
    }
    html += '</div>';

    html += '<section class="hrooms"><div class="caps">Rooms</div><div class="rgrid">';
    for (var r = 0; r < rooms.length; r++) html += roomCell(rooms[r]);
    html += '</div></section>';

    if (board.scenes && board.scenes.length) {
      html += '<section class="scenes"><div class="caps">Scenes</div><div class="pills">';
      for (var s = 0; s < board.scenes.length; s++) html += scenePill(board.scenes[s]);
      html += '</div></section>';
    }
    html += '<footer class="ft"><button class="link" data-action="sign-out">Sign out</button></footer>';
    return html;
  }

  function bigNumber(big) {
    var html = '<div class="temp"><span class="n">' + escapeHtml(big.value) + '</span><span class="s">';
    if (big.line) {
      var working = /^(heating|cooling)/i.test(big.line);
      html +=
        '<span class="l1">' +
        (working ? '<span class="dot chg"></span>' : '') +
        escapeHtml(big.line) +
        '</span>';
    }
    html += '<span class="cap">' + escapeHtml(big.caption || big.label) + '</span></span></div>';
    return html;
  }

  function facts(list) {
    if (!list || !list.length) return '';
    var html = '<div class="facts">';
    for (var f = 0; f < list.length; f++) {
      var fact = list[f];
      html +=
        '<div class="f">' +
        icon(FACT_ICON[fact.key]) +
        '<span class="ft-tx"><span class="v' +
        (fact.tone === 'done' ? ' done' : '') +
        '">' +
        escapeHtml(fact.value) +
        '</span><span class="cap">' +
        escapeHtml(fact.caption) +
        '</span></span></div>';
    }
    return html + '</div>';
  }

  function exception(ex) {
    if (!ex) return '';
    if (ex.tone === 'done') {
      return '<div class="alert ok"><span class="dot done"></span>' + escapeHtml(ex.text) + '</div>';
    }
    var caption = [];
    if (ex.since) caption.push('Since ' + timeOf(ex.since));
    else if (ex.caption) caption.push(ex.caption);
    if (ex.more > 0) caption.push(ex.more + ' more');
    var target = ex.entityId ? deviceRoom(ex.entityId) : null;
    return (
      '<div class="alert">' +
      '<span class="ai">' +
      icon('grid') +
      '</span><span class="tx"><span class="t">' +
      escapeHtml(ex.text) +
      '</span><span class="cap">' +
      escapeHtml(caption.join(' · ')) +
      '</span></span>' +
      (target
        ? '<button class="pill" data-action="room" data-room="' + escapeHtml(target) + '">View</button>'
        : '') +
      '</div>'
    );
  }

  function ruler(device) {
    var min = device.minTemperature != null ? device.minTemperature : 7;
    var max = device.maxTemperature != null ? device.maxTemperature : 30;
    var span = max - min > 0 ? max - min : 1;
    var ticks = 25;
    var target = Math.round(((device.targetTemperature - min) / span) * (ticks - 1));
    var now =
      device.currentTemperature != null
        ? Math.round(((device.currentTemperature - min) / span) * (ticks - 1))
        : -1;
    var html = '<div class="mr" aria-hidden="true">';
    for (var i = 0; i < ticks; i++) {
      var cls = i === target ? 'tg' : i === now ? 'ov' : i % 4 === 0 ? 'h' : '';
      html += '<i class="' + cls + '"></i>';
    }
    return html + '</div>';
  }

  function tile(spec) {
    var device = devicesById[spec.entityId];
    var caps = '<span class="caps">' + escapeHtml(spec.caption) + '</span>';
    var text =
      '<span class="tx"><span class="big">' +
      escapeHtml(spec.value) +
      '</span><span class="cap">' +
      (device && device.hvacAction === 'heating' ? '<span class="dot chg"></span>' : '') +
      escapeHtml(spec.detail) +
      '</span></span>';
    var cls = 'tl' + (device && isArmed(device.entityId) ? ' armed' : '') + (device && busy[device.entityId] ? ' busy' : '');
    if (spec.kind === 'climate' && device && device.targetTemperature != null && device.controllable) {
      var id = escapeHtml(device.entityId);
      return (
        '<div class="' +
        cls +
        '">' +
        caps +
        '<span class="tbot">' +
        ruler(device) +
        '<span class="tf">' +
        text +
        '<span class="stp">' +
        '<button class="rb" data-action="step" data-entity="' +
        id +
        '" data-dir="-1" aria-label="Cooler">−</button>' +
        '<button class="rb" data-action="step" data-entity="' +
        id +
        '" data-dir="1" aria-label="Warmer">+</button>' +
        '</span></span></span></div>'
      );
    }
    var action = device ? primaryTap(device) : null;
    if (spec.kind === 'media' && action) {
      return (
        '<div class="' +
        cls +
        ' media">' +
        caps +
        '<span class="tf">' +
        text +
        '<button class="rb fill" data-action="tap" data-entity="' +
        escapeHtml(device.entityId) +
        '" data-service="' +
        action.service +
        '" aria-label="' +
        (device.state === 'playing' ? 'Pause' : 'Play') +
        '">' +
        icon(device.state === 'playing' ? 'pause' : 'play') +
        '</button></span></div>'
      );
    }
    if (action) {
      return (
        '<div role="button" tabindex="0" class="' +
        cls +
        '" data-action="tap" data-entity="' +
        escapeHtml(device.entityId) +
        '" data-service="' +
        action.service +
        '">' +
        caps +
        (isArmed(device.entityId)
          ? '<span class="tx"><span class="big">Tap again</span><span class="cap">to confirm</span></span>'
          : text) +
        '</div>'
      );
    }
    return '<div class="' + cls + '">' + caps + text + '</div>';
  }

  function lightDots(room) {
    var html = '<span class="dots">';
    for (var i = 0; i < room.lights.length; i++) {
      var light = room.lights[i];
      var warm = light.kelvin == null || light.kelvin < 3500;
      html += '<i class="ld' + (light.on ? (warm ? ' on' : ' on cool') : '') + '"></i>';
    }
    return html + '</span>';
  }

  function roomCell(room) {
    var now = room.now && room.now.length ? room.now.join(' · ') : 'Quiet';
    return (
      '<div role="button" tabindex="0" class="rc" data-action="room" data-room="' +
      escapeHtml(room.name) +
      '"><span class="top"><span class="nm">' +
      escapeHtml(room.name) +
      '</span>' +
      (room.active ? '<span class="dot chg"></span>' : '') +
      '<span class="sp"></span>' +
      (room.temperature ? '<span class="mono">' + escapeHtml(room.temperature) + '</span>' : '') +
      '</span><span class="bot">' +
      (room.lights && room.lights.length ? lightDots(room) : '') +
      '<span class="now' +
      (room.active ? '' : ' quiet') +
      '">' +
      escapeHtml(now) +
      '</span></span></div>'
    );
  }

  function scenePill(scene) {
    return (
      '<button class="pill scene' +
      (isArmed(scene.entityId) ? ' armed' : '') +
      '" data-action="tap" data-entity="' +
      escapeHtml(scene.entityId) +
      '" data-service="turn_on">' +
      escapeHtml(isArmed(scene.entityId) ? 'Tap again to confirm' : scene.name) +
      '</button>'
    );
  }

  var GROUPS = [
    { title: 'Lights', kinds: ['light'] },
    { title: 'Climate', kinds: ['climate'] },
    { title: 'Music', kinds: ['media'] },
    { title: 'Switches', kinds: ['switch', 'fan'] },
    { title: 'Doors and windows', kinds: ['lock', 'cover', 'garage', 'contact'] },
    { title: 'Sensors', kinds: null },
  ];

  var KIND_ICON = {
    light: 'bulb',
    climate: 'room',
    media: 'play',
    lock: 'lock',
    cover: 'grid',
    garage: 'grid',
    contact: 'grid',
    alarm: 'shield',
    power: 'bolt',
    energy: 'bolt',
  };

  function roomDevices(room) {
    var list = [];
    for (var i = 0; i < room.deviceIds.length; i++) {
      var device = devicesById[room.deviceIds[i]];
      if (device && device.kind !== 'scene') list.push(device);
    }
    return list;
  }

  function summaryCell(caps, value, caption, changed) {
    return (
      '<div class="sm"><span class="caps">' +
      escapeHtml(caps) +
      '</span><span class="v">' +
      (changed ? '<span class="dot chg"></span>' : '') +
      escapeHtml(value) +
      '</span><span class="cap">' +
      escapeHtml(caption || '') +
      '</span></div>'
    );
  }

  function roomSummary(room, devices) {
    var cells = '';
    var thermostat = null;
    var media = null;
    for (var i = 0; i < devices.length; i++) {
      if (devices[i].kind === 'climate' && !thermostat) thermostat = devices[i];
      if (devices[i].kind === 'media' && !media) media = devices[i];
    }
    if (room.temperature || thermostat) {
      cells += summaryCell(
        'Temperature',
        room.temperature || (thermostat && thermostat.value),
        thermostat ? thermostat.detail || thermostat.value : '',
        !!(thermostat && thermostat.hvacAction === 'heating')
      );
    }
    if (room.lights && room.lights.length) {
      cells += summaryCell(
        'Light',
        room.lightsOn ? room.lightsOn + ' of ' + room.lights.length + ' on' : 'All off',
        '',
        room.lightsOn > 0
      );
    }
    if (media) cells += summaryCell('Music', media.state === 'playing' ? 'Playing' : media.value, media.detail);
    if (room.co2 || room.humidity) {
      cells += summaryCell(
        'Air',
        room.co2 || room.humidity,
        room.co2 && room.humidity ? 'Humidity ' + room.humidity : ''
      );
    }
    return cells ? '<div class="summary">' + cells + '</div>' : '';
  }

  function roomView(board, room) {
    var devices = roomDevices(room);
    var lightCount = room.lights ? room.lights.length : 0;
    var meta = devices.length + (devices.length === 1 ? ' device' : ' devices');
    if (lightCount) meta += ' · ' + room.lightsOn + ' of ' + lightCount + ' lights on';
    var html =
      '<header class="hd"><h1 class="title">' +
      escapeHtml(room.name) +
      '</h1><span class="date">' +
      escapeHtml(meta) +
      '</span><span class="sp"></span>' +
      (room.lightsOn > 0
        ? '<button class="act" data-action="lights-off">' + icon('bulb') + 'Lights off</button>'
        : '') +
      '<button class="rb" data-action="close" aria-label="Close">' +
      icon('close') +
      '</button></header>';
    html += roomSummary(room, devices);
    var used = {};
    for (var g = 0; g < GROUPS.length; g++) {
      var group = GROUPS[g];
      var rows = '';
      for (var i = 0; i < devices.length; i++) {
        var device = devices[i];
        if (used[device.entityId]) continue;
        if (group.kinds && group.kinds.indexOf(device.kind) < 0) continue;
        used[device.entityId] = true;
        rows += deviceRow(device);
      }
      if (rows) html += '<section class="grp"><div class="caps">' + group.title + '</div>' + rows + '</section>';
    }
    if (!devices.length) html += '<p class="status">Nothing in this room is shown in Home.</p>';
    return html;
  }

  function lightsOff() {
    var board = lastView && lastView.dashboard;
    if (!board || !openRoom) return;
    var rooms = board.allRooms && board.allRooms.length ? board.allRooms : board.rooms;
    for (var r = 0; r < rooms.length; r++) {
      if (rooms[r].name !== openRoom) continue;
      var devices = roomDevices(rooms[r]);
      for (var i = 0; i < devices.length; i++) {
        if (devices[i].kind === 'light' && devices[i].on && devices[i].controllable) {
          tap(devices[i].entityId, 'turn_off');
        }
      }
    }
  }

  function isArmed(entityId) {
    return armed && armed.entityId === entityId && armed.until > Date.now();
  }

  function classes(device) {
    var list = ['row'];
    if (device.on) list.push('on');
    if (device.open) list.push('open');
    if (device.unavailable) list.push('gone');
    if (isArmed(device.entityId)) list.push('armed');
    if (busy[device.entityId]) list.push('busy');
    return list.join(' ');
  }

  /** The one tap a tile makes, or null when it only reads. */
  function primaryTap(device) {
    if (!device.controllable || device.unavailable) return null;
    switch (device.kind) {
      case 'light':
      case 'switch':
      case 'fan':
        return { service: device.on ? 'turn_off' : 'turn_on' };
      case 'cover':
      case 'garage':
        return { service: device.open ? 'close_cover' : 'open_cover' };
      case 'lock':
        return { service: device.open ? 'lock' : 'unlock' };
      case 'media':
        return { service: device.state === 'playing' ? 'media_pause' : 'media_play' };
      default:
        return null;
    }
  }

  function deviceRow(device) {
    var id = escapeHtml(device.entityId);
    var action = primaryTap(device);
    var climate =
      device.kind === 'climate' &&
      device.controllable &&
      !device.unavailable &&
      device.targetTemperature != null;
    var detail = isArmed(device.entityId)
      ? 'Tap again to confirm'
      : device.unavailable
        ? 'Not responding'
        : device.detail || '';
    var html =
      '<span class="ri' +
      (device.on && !climate ? ' on' : '') +
      (device.open ? ' open' : '') +
      '">' +
      icon(KIND_ICON[device.kind] || 'grid') +
      '</span><span class="rt"><span class="nm">' +
      escapeHtml(device.name) +
      '</span>' +
      (detail ? '<span class="cap">' + escapeHtml(detail) + '</span>' : '') +
      '</span><span class="mono' +
      (device.open ? ' open' : '') +
      '">' +
      escapeHtml(device.value) +
      '</span>';
    if (climate) {
      return (
        '<div class="' +
        classes(device) +
        '">' +
        html +
        '<span class="stp">' +
        '<button class="rb" data-action="step" data-entity="' +
        id +
        '" data-dir="-1" aria-label="Cooler">−</button>' +
        '<button class="rb" data-action="step" data-entity="' +
        id +
        '" data-dir="1" aria-label="Warmer">+</button>' +
        '</span></div>'
      );
    }
    if (!action) return '<div class="' + classes(device) + '">' + html + '</div>';
    return (
      '<div role="button" tabindex="0" class="' +
      classes(device) +
      '" data-action="tap" data-entity="' +
      id +
      '" data-service="' +
      escapeHtml(action.service) +
      '">' +
      html +
      '</div>'
    );
  }

  function rerender() {
    if (lastView) render(lastView);
  }

  function tap(entityId, service, value) {
    if (busy[entityId]) return;
    var body = { entityId: entityId, service: service };
    if (value !== undefined) body.value = value;
    if (isArmed(entityId) && armed.service === service) body.acknowledged = true;
    busy[entityId] = true;
    rerender();
    api('POST', '/api/home/tap', body, function (status, json) {
      delete busy[entityId];
      if (status === 428) {
        armed = { entityId: entityId, service: service, until: Date.now() + ARM_MS };
        setTimeout(rerender, ARM_MS + 50);
      } else {
        armed = null;
        if (status === 200 && json && json.status === 'failed')
          toast(json.summary || 'That didn’t work');
        else if (status !== 200) toast((json && json.error) || 'That didn’t work');
      }
      rerender();
      scheduleLoad(status === 200 ? 1200 : POLL_MS);
    });
  }

  function step(entityId, direction) {
    var device = devicesById[entityId];
    if (!device || device.targetTemperature == null) return;
    var size = device.temperatureStep || 0.5;
    var next = Math.round((device.targetTemperature + direction * size) / size) * size;
    if (device.minTemperature != null && next < device.minTemperature) next = device.minTemperature;
    if (device.maxTemperature != null && next > device.maxTemperature) next = device.maxTemperature;
    device.targetTemperature = next;
    device.value = next + '°';
    if (dashboard) {
      for (var t = 0; t < dashboard.tiles.length; t++) {
        if (dashboard.tiles[t].entityId === entityId) dashboard.tiles[t].value = next + '°';
      }
    }
    tap(entityId, 'set_temperature', next);
  }

  function signOut() {
    send('POST', '/api/auth/logout', {}, function () {
      showSignIn();
    });
  }

  app.addEventListener('click', function (event) {
    var target = event.target;
    while (target && target !== app && !target.getAttribute('data-action'))
      target = target.parentNode;
    if (!target || target === app) return;
    var action = target.getAttribute('data-action');
    var entityId = target.getAttribute('data-entity');
    if (action === 'tap') tap(entityId, target.getAttribute('data-service'));
    else if (action === 'step') step(entityId, Number(target.getAttribute('data-dir')));
    else if (action === 'room') {
      openRoom = target.getAttribute('data-room');
      rerender();
      window.scrollTo(0, 0);
    } else if (action === 'lights-off') {
      lightsOff();
    } else if (action === 'close') {
      openRoom = null;
      rerender();
    } else if (action === 'sign-out') signOut();
  });

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && accessToken) scheduleLoad(0);
  });

  refreshSession(function (outcome) {
    if (outcome === 'ok') showHome();
    else if (outcome === 'signed-out') showSignIn();
    else {
      app.innerHTML = '<p class="status">Can’t reach the server. Trying again…</p>';
      setTimeout(function () {
        location.reload();
      }, 15000);
    }
  });
})();

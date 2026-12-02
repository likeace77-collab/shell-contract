/* SHELL CONTRACT — 온라인 서버 (Express + Socket.IO, 서버 권위 모델)
 *  - 판정은 전부 여기서 MPEngine(원작 멀티 규칙, 2~4인)으로 한다. 클라이언트는 행동 요청만 보낸다.
 *  - 좌석 i 의 엔진 id = 's' + i. 각 좌석에는 viewFor/filterEvent 로 가린 정보만 보낸다.
 *  - 로비: 방장이 봇을 추가/제거하고 시작한다(사람+봇 2~4명).
 *  - 게임 중 나가거나 45초 넘게 연결이 끊긴 사람은 봇이 대신 둔다.
 */
'use strict';
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { MPEngine, MPBot } = require('./engine.js');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 4;
const ALPH = 'abcdefghjkmnpqrstuvwxyz23456789';
const TAKEOVER_MS = 45 * 1000;
const IDLE_EMPTY_MS = 10 * 60 * 1000;
const IDLE_MAX_MS = 3 * 60 * 60 * 1000;

const app = express();
app.get('/', (_q, r) => r.sendFile(path.join(__dirname, 'index.html')));
app.get('/engine.js', (_q, r) => r.sendFile(path.join(__dirname, 'engine.js')));
for (const f of ['manifest.webmanifest', 'sw.js', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'favicon-32.png']){
  app.get('/' + f, (_q, r) => r.sendFile(path.join(__dirname, f)));
}
app.get('/favicon.ico', (_q, r) => r.sendFile(path.join(__dirname, 'favicon-32.png')));
app.get('/healthz', (_q, r) => r.send('ok'));
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize:1e4 });

/** code -> { code, seats:[{ sid, name, token, bot }], state|null, touched, botT, offT:{} } */
const rooms = new Map();
const newCode = () => { let c; do { c = Array.from(crypto.randomBytes(4), b => ALPH[b % ALPH.length]).join(''); } while (rooms.has(c)); return c; };
const newToken = () => crypto.randomBytes(16).toString('hex');
const clean = n => (String(n || '').toUpperCase().replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 10)) || 'PLAYER';
const seatId = i => 's' + i;
const humans = room => room.seats.filter(s => !s.bot);

function sendLobby(room){
  const players = room.seats.map(s => ({ name:s.name, bot:s.bot, online:s.bot || !!s.sid }));
  room.seats.forEach((s, i) => { if (s.sid) io.to(s.sid).emit('lobby', { code:room.code, players, you:i, host:i === 0, started:!!room.state }); });
}
function publish(room, events){
  room.touched = Date.now();
  room.seats.forEach((s, i) => {
    if (!s.sid) return;
    io.to(s.sid).emit('ev', { ev:events.map(e => MPEngine.filterEvent(e, seatId(i))), view:MPEngine.viewFor(room.state, seatId(i)) });
  });
  scheduleBot(room, events);
}
function applyAct(room, act){
  const r = MPEngine.apply(room.state, act);
  if (r.ok){ room.state = r.state; publish(room, r.events); }
  return r;
}
/** 연출 시간을 대략 계산해서 봇이 너무 빨리 두지 않게 한다 */
function botDelay(events){
  let ms = 1400;
  for (const e of events || []){
    if (e.t === 'shoot') ms += 4200; else if (e.t === 'item' || e.t === 'steal') ms += 2600;
    else if (e.t === 'load') ms += 4500; else if (e.t === 'roundStart') ms += 2600; else if (e.t === 'skip') ms += 1400;
  }
  return Math.min(ms, 16000);
}
function scheduleBot(room, events){
  clearTimeout(room.botT);
  const s = room.state; if (!s || s.phase !== 'playing') return;
  const i = Number(String(s.turn).slice(1)), seat = room.seats[i];
  if (!seat) return;
  if (seat.bot){
    room.botT = setTimeout(() => {
      if (rooms.get(room.code) !== room || !room.state || room.state.turn !== seatId(i)) return;
      let a = MPBot.decide(MPEngine.viewFor(room.state, seatId(i)));
      let r = applyAct(room, a);
      if (!r.ok) applyAct(room, { type:'SHOOT', actor:seatId(i), target:seatId(i) });
    }, botDelay(events));
  } else if (!seat.sid){
    room.botT = setTimeout(() => takeover(room, i), TAKEOVER_MS);
  }
}
function takeover(room, i){
  const seat = room.seats[i]; if (!seat || seat.bot || seat.sid) return;
  seat.bot = true; seat.token = null; seat.name = seat.name + '(봇)';
  if (room.state){ const p = room.state.players[i]; p.bot = true; p.name = seat.name.slice(0, 13); }
  sendLobby(room);
  if (!humans(room).length){ rooms.delete(room.code); clearTimeout(room.botT); return; }
  room.seats.forEach(s => { if (s.sid) io.to(s.sid).emit('sync', { view:MPEngine.viewFor(room.state, seatId(room.seats.indexOf(s))) }); });
  scheduleBot(room, []);
}

io.on('connection', sock => {
  let my = null; // { room, i }
  const findI = () => my ? my.room.seats.findIndex(s => s.sid === sock.id) : -1;

  function detach(explicit){
    if (!my) return;
    const room = my.room, i = findI(); my = null;
    if (i < 0) return;
    const seat = room.seats[i];
    seat.sid = null; room.touched = Date.now();
    if (!room.state){
      if (explicit){ room.seats.splice(i, 1); if (!humans(room).length) rooms.delete(room.code); }
      sendLobby(room); return;
    }
    if (explicit) takeover(room, i);
    else { sendLobby(room); if (room.state.turn === seatId(i)) scheduleBot(room, []); }
  }
  function attach(room, i){
    room.seats[i].sid = sock.id; my = { room, i };
    sock.emit('room', { code:room.code, token:room.seats[i].token, seat:i });
    sendLobby(room);
  }

  sock.on('create', d => {
    detach(true);
    const code = newCode();
    const room = { code, seats:[{ sid:null, name:clean(d && d.name), token:newToken(), bot:false }], state:null, touched:Date.now(), botT:0 };
    rooms.set(code, room); attach(room, 0);
  });
  sock.on('join', d => {
    const code = String(d && d.code || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const room = rooms.get(code);
    if (!room) return sock.emit('err', { msg:'그런 방은 없다. 코드를 확인하라.', lobby:true });
    if (room.state) return sock.emit('err', { msg:'이미 게임이 시작된 방이다.', lobby:true });
    if (room.seats.length >= MAX_PLAYERS) return sock.emit('err', { msg:'자리가 다 찼다 (최대 4명).', lobby:true });
    if (my && my.room === room) return;
    detach(true);
    room.seats.push({ sid:null, name:clean(d && d.name), token:newToken(), bot:false });
    attach(room, room.seats.length - 1);
  });
  sock.on('rejoin', d => {
    const room = rooms.get(String(d && d.code || ''));
    const i = room ? room.seats.findIndex(s => s.token && s.token === (d && d.token)) : -1;
    if (i < 0) return sock.emit('gone', {});
    attach(room, i);
    if (room.state){ sock.emit('sync', { view:MPEngine.viewFor(room.state, seatId(i)) }); scheduleBot(room, []); }
  });
  sock.on('addBot', () => {
    const i = findI(); if (i !== 0) return;
    const room = my.room; if (room.state || room.seats.length >= MAX_PLAYERS) return;
    const n = room.seats.filter(s => s.bot).length + 1;
    room.seats.push({ sid:null, name:'봇 ' + n, token:null, bot:true }); sendLobby(room);
  });
  sock.on('removeBot', () => {
    const i = findI(); if (i !== 0) return;
    const room = my.room; if (room.state) return;
    for (let k = room.seats.length - 1; k > 0; k--) if (room.seats[k].bot){ room.seats.splice(k, 1); break; }
    sendLobby(room);
  });
  sock.on('start', () => {
    const i = findI(); if (i !== 0) return;
    const room = my.room; if (room.state) return;
    if (room.seats.length < 2) return sock.emit('err', { msg:'최소 2명이 필요하다. 친구를 부르거나 봇을 추가하라.', lobby:true });
    room.state = MPEngine.createState({ names:room.seats.map(s => s.name), bots:room.seats.map(s => s.bot) });
    sendLobby(room);
    applyAct(room, { type:'START_GAME' });
  });
  sock.on('act', d => {
    const i = findI(); if (i < 0 || !my.room.state) return;
    const a = (d && d.a) || {}, me = seatId(i), act = { type:a.type };
    if (a.type === 'SHOOT') Object.assign(act, { actor:me, target:String(a.target || me) });
    else if (a.type === 'USE_ITEM'){
      Object.assign(act, { actor:me, index:a.index | 0 });
      if (a.target) act.target = String(a.target);
      if (a.steal) act.steal = { from:String(a.steal.from || ''), index:a.steal.index | 0, target:a.steal.target ? String(a.steal.target) : undefined };
    } else if (a.type === 'NEXT_ROUND'){ /* 누구나 */ }
    else if (a.type === 'REMATCH'){ if (i !== 0) return sock.emit('err', { msg:'재대결은 방장이 시작한다.' }); }
    else return;
    const r = applyAct(my.room, act);
    if (!r.ok && act.actor) sock.emit('err', { msg:r.error });
  });
  sock.on('leave', () => detach(true));
  sock.on('disconnect', () => detach(false));
});

setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms){
    const someone = r.seats.some(s => s.sid);
    if ((!someone && now - r.touched > IDLE_EMPTY_MS) || now - r.touched > IDLE_MAX_MS){ clearTimeout(r.botT); rooms.delete(code); }
  }
}, 60 * 1000).unref();

server.listen(PORT, () => console.log('SHELL CONTRACT server on :' + PORT));

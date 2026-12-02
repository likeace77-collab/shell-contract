/* SHELL CONTRACT — 온라인 서버 (Express + Socket.IO, 서버 권위 모델)
 *  - 게임 판정은 전부 여기서 GameEngine 으로 한다. 클라이언트는 행동 요청만 보낸다.
 *  - 좌석: 방을 만든 사람 = 'player', 들어온 사람 = 'dealer'.
 *  - 각 좌석에는 filterEvent / viewFor 로 비공개 정보(탄 순서, 상대의 돋보기 결과)를 가린 것만 보낸다.
 */
'use strict';
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { GameEngine } = require('./engine.js');

const PORT = process.env.PORT || 3000;
const SEATS = ['player', 'dealer'];
const other = s => (s === 'player' ? 'dealer' : 'player');
const ALPH = 'abcdefghjkmnpqrstuvwxyz23456789';
const IDLE_EMPTY_MS = 10 * 60 * 1000;   // 둘 다 없으면 10분 뒤 방 삭제
const IDLE_MAX_MS = 3 * 60 * 60 * 1000; // 3시간 동안 아무 일 없으면 삭제

const app = express();
// 폴더 없이 파일만 두는 구조: 필요한 두 파일만 내보낸다 (server.js 등은 공개하지 않음)
app.get('/', (_q, r) => r.sendFile(path.join(__dirname, 'index.html')));
app.get('/engine.js', (_q, r) => r.sendFile(path.join(__dirname, 'engine.js')));
// 앱 설치(PWA)용 파일
for (const f of ['manifest.webmanifest', 'sw.js', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'favicon-32.png']){
  app.get('/' + f, (_q, r) => r.sendFile(path.join(__dirname, f)));
}
app.get('/favicon.ico', (_q, r) => r.sendFile(path.join(__dirname, 'favicon-32.png')));
app.get('/healthz', (_q, r) => r.send('ok'));
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize:1e4 });

/** code -> { code, state, seats:{ player:{sid,name,token}|null, dealer:… }, touched } */
const rooms = new Map();
const newCode = () => { let c; do { c = Array.from(crypto.randomBytes(4), b => ALPH[b % ALPH.length]).join(''); } while (rooms.has(c)); return c; };
const newToken = () => crypto.randomBytes(16).toString('hex');
const clean = n => (String(n || '').toUpperCase().replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 10)) || 'PLAYER';

function toSeat(room, seat, event, data){
  const s = room.seats[seat];
  if (s && s.sid) io.to(s.sid).emit(event, data);
}
function publish(room, events){
  room.touched = Date.now();
  for (const seat of SEATS){
    toSeat(room, seat, 'ev', {
      ev: events.map(e => GameEngine.filterEvent(e, seat)),
      view: GameEngine.viewFor(room.state, seat)
    });
  }
}

io.on('connection', sock => {
  let my = null; // { room, seat }

  function detach(explicit){
    if (!my) return;
    const { room, seat } = my; my = null;
    const s = room.seats[seat];
    if (!s || s.sid !== sock.id) return;
    s.sid = null; room.touched = Date.now();
    if (explicit) s.token = null; // 스스로 나가면 좌석 반납
    toSeat(room, other(seat), 'opp', { name:s.name, online:false, left:!!explicit });
    if (SEATS.every(k => !room.seats[k] || !room.seats[k].token)) rooms.delete(room.code);
  }

  sock.on('create', d => {
    detach(true);
    const name = clean(d && d.name), code = newCode(), token = newToken();
    const room = { code, state:GameEngine.createState({ mode:'pvp', playerName:name }), seats:{ player:{ sid:sock.id, name, token }, dealer:null }, touched:Date.now() };
    rooms.set(code, room); my = { room, seat:'player' };
    sock.emit('room', { code, seat:'player', token, oppName:null });
  });

  sock.on('join', d => {
    const code = String(d && d.code || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const room = rooms.get(code);
    if (!room) return sock.emit('err', { msg:'그런 방은 없다. 코드를 확인하라.', lobby:true });
    if (room.seats.dealer) return sock.emit('err', { msg:'이미 두 명이 들어간 방이다.', lobby:true });
    if (my && my.room === room) return;
    detach(true);
    const name = clean(d && d.name), token = newToken();
    room.seats.dealer = { sid:sock.id, name, token }; my = { room, seat:'dealer' };
    sock.emit('room', { code, seat:'dealer', token, oppName:room.seats.player.name });
    toSeat(room, 'player', 'opp', { name, online:true });
    const r = GameEngine.apply(room.state, { type:'START_GAME', name:room.seats.player.name, oppName:name });
    if (r.ok){ room.state = r.state; publish(room, r.events); }
  });

  sock.on('rejoin', d => {
    const room = rooms.get(String(d && d.code || ''));
    const seat = room && SEATS.find(s => room.seats[s] && room.seats[s].token && room.seats[s].token === (d && d.token));
    if (!seat) return sock.emit('gone', {});
    room.seats[seat].sid = sock.id; my = { room, seat }; room.touched = Date.now();
    sock.emit('sync', { view:GameEngine.viewFor(room.state, seat) });
    const o = room.seats[other(seat)];
    if (o && o.sid) toSeat(room, other(seat), 'opp', { name:room.seats[seat].name, online:true });
    else if (o) sock.emit('opp', { name:o.name, online:false });
  });

  sock.on('act', d => {
    if (!my || !my.room.seats.dealer) return;
    const a = (d && d.a) || {}, act = { type:a.type };
    if (a.type === 'SHOOT') Object.assign(act, { actor:my.seat, target:a.target === 'self' ? 'self' : 'opponent' });
    else if (a.type === 'USE_ITEM') Object.assign(act, { actor:my.seat, index:(a.index | 0) });
    else if (a.type !== 'NEXT_ROUND' && a.type !== 'REMATCH') return;
    const r = GameEngine.apply(my.room.state, act);
    if (!r.ok){ if (act.actor) sock.emit('err', { msg:r.error }); return; }
    my.room.state = r.state;
    publish(my.room, r.events);
  });

  sock.on('leave', () => detach(true));
  sock.on('disconnect', () => detach(false));
});

setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms){
    const someone = SEATS.some(s => r.seats[s] && r.seats[s].sid);
    if ((!someone && now - r.touched > IDLE_EMPTY_MS) || now - r.touched > IDLE_MAX_MS) rooms.delete(code);
  }
}, 60 * 1000).unref();

server.listen(PORT, () => console.log('SHELL CONTRACT server on :' + PORT));

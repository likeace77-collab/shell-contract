/* SHELL CONTRACT — 공용 게임 엔진 (서버·브라우저 공용, DOM 의존성 없음)
 * 서버: const { GameEngine } = require('./public/engine.js')
 * 브라우저: <script src="engine.js"></script> 후 전역 GameEngine / DealerAI */
'use strict';
/*ENGINE-START*/
/* ==========================================================================
 * 1) GameEngine — 순수 로직 계층 (DOM 의존성 없음)
 * --------------------------------------------------------------------------
 *  - gameState 는 JSON 직렬화 가능한 순수 객체. 네트워크로 그대로 전송 가능.
 *  - 난수는 state.rng(mulberry32 시드)에서만 뽑는다 → 같은 시드 + 같은 액션 순서
 *    = 같은 결과. 서버 권위 모델에선 서버만 apply() 를 실행하고,
 *    호스트/클라이언트 모델에선 호스트가 실행 후 이벤트를 브로드캐스트하면 된다.
 *  - apply(state, action) → { ok, state(새 객체), events[] }
 *    action = { type, actor:'player'|'dealer', ... }  (actor 는 서버에서 소켓 기준으로 검증)
 *  - viewFor(state, viewer): 비공개 정보(탄 순서, 상대의 돋보기 결과)를 가린 상태.
 *  - filterEvent(event, viewer): 이벤트에서 비공개 정보 제거.
 * ========================================================================== */
const GameEngine = (() => {
  /* 원작(일반 모드) 수치
   *  - 라운드 I : 체력 2, 아이템 없음, 탄 구성 고정 (1실 2공 → 3실 2공, 순서만 무작위)
   *  - 라운드 II: 체력 4, 로드마다 아이템 2개, 첫 로드 1실 1공
   *  - 라운드 III: 체력 5, 로드마다 아이템 4개, 체력 2 이하에서 제세동기 전선 절단(회복 불가)
   *  - 라운드 I·II 에서 죽으면 제세동기로 부활해 라운드 I 부터 다시. 라운드 III 의 죽음은 끝. */
  const ROUNDS = {
    1:{ hp:2, items:0, fixed:[[1,2],[3,2]] },
    2:{ hp:4, items:2, fixed:[[1,1]] },
    3:{ hp:5, items:4, fixed:[] }
  };
  const LAST_ROUND = 3;
  const MAX_SLOTS = 8;
  const ITEM_IDS = ['magnifier','beer','saw','cuffs','cigarette'];
  const ITEMS = {
    magnifier:{ name:'돋보기', desc:'약실의 다음 한 발이 실탄인지 공포탄인지 확인한다.' },
    beer:     { name:'맥주',   desc:'다음 탄 1발을 펌프로 배출하고 무엇이었는지 공개한다.' },
    saw:      { name:'핸드쏘', desc:'총열을 잘라 이번 발사의 실탄 피해를 2로 만든다.' },
    cuffs:    { name:'수갑',   desc:'상대의 다음 턴 1회를 건너뛰게 한다.' },
    cigarette:{ name:'담배',   desc:'체력을 1 회복한다. (최대치 초과 불가)' }
  };
  const IDS = ['player','dealer'];
  const other = id => id === 'player' ? 'dealer' : 'player';

  /* ---- 시드 기반 RNG (mulberry32). 상태는 state.rng 정수 하나 ---- */
  function rand(s){
    s.rng = (s.rng + 0x6D2B79F5) | 0;
    let t = s.rng;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  const randInt = (s, a, b) => a + Math.floor(rand(s) * (b - a + 1));

  function makePlayer(id, name){
    // cuffed: 다음 턴 스킵 예정 / cuffBroken: 방금 풀림(재속박 불가, 정상적으로 턴이 넘어오면 해제)
    return { id, name, hp:0, items:[], saw:false, cuffed:false, cuffBroken:false };
  }

  function createState({ seed, playerName, mode } = {}){
    const sd = (seed == null ? (Date.now() ^ (Math.random() * 1e9)) : seed) >>> 0;
    return {
      v:1, seed:sd, rng:sd | 0, mode: mode === 'pvp' ? 'pvp' : 'solo', wins:{ player:0, dealer:0 },
      phase:'idle',            // idle | playing | roundOver | down(라운드 I·II 사망) | gameOver | victory
      round:0, maxHp:0, turn:'player', turnCount:0, loadInRound:0, revives:0,
      shells:[],               // 비공개: shells[0] 이 약실의 다음 탄
      loadInfo:{ live:0, blank:0 }, loadNo:0,
      spent:[],                // 이번 로드에서 배출된 탄(공개)
      knowledge:{ player:null, dealer:null }, // 각자 돋보기로 알고 있는 shells[0] 정보
      players:{ player:makePlayer('player', playerName || 'PLAYER'), dealer:makePlayer('dealer', 'DEALER') }
    };
  }

  const wiresCut = (s, id) => s.round === LAST_ROUND && s.players[id].hp <= 2;

  /* ---- 새 탄창 장전 + 아이템 분배 ---- */
  function newLoad(s, ev){
    const fixed = ROUNDS[s.round].fixed[s.loadInRound];
    let total, live;
    if (fixed){ live = fixed[0]; total = fixed[0] + fixed[1]; }
    else {
      total = randInt(s, 2, 8);   // 최대 8발, 실탄·공포탄 최소 1발씩
      live = Math.round(total / 2 + (rand(s) - 0.5) * 2);
      live = Math.max(1, Math.min(total - 1, live));
    }
    s.loadInRound++;
    const shells = Array(live).fill('live').concat(Array(total - live).fill('blank'));
    for (let i = shells.length - 1; i > 0; i--){ const j = Math.floor(rand(s) * (i + 1)); [shells[i], shells[j]] = [shells[j], shells[i]]; }
    s.shells = shells; s.loadInfo = { live, blank: total - live }; s.spent = []; s.loadNo++;
    s.knowledge = { player:null, dealer:null };
    for (const id of IDS){ const p = s.players[id]; p.saw = false; p.cuffed = false; p.cuffBroken = false; }
    ev.push({ t:'load', live, blank: total - live, loadNo: s.loadNo });
    const n = ROUNDS[s.round].items;
    if (n > 0) for (const id of IDS){
      const p = s.players[id], added = []; let dropped = 0;
      for (let i = 0; i < n; i++){
        const it = ITEM_IDS[Math.floor(rand(s) * ITEM_IDS.length)];
        if (p.items.length < MAX_SLOTS){ p.items.push(it); added.push(it); } else dropped++;
      }
      ev.push({ t:'items', who:id, added, dropped, items:[...p.items] });
    }
    // 원작(솔로)처럼 새 로드는 항상 플레이어부터. PvP 는 공정하게 로드마다 선공 교대
    s.turn = s.mode === 'pvp' ? (s.loadNo % 2 ? 'player' : 'dealer') : 'player';
  }

  function startRound(s, ev, r){
    s.round = r; s.maxHp = ROUNDS[r].hp; s.phase = 'playing'; s.loadInRound = 0;
    for (const id of IDS){ const p = s.players[id]; p.hp = s.maxHp; p.items = []; }
    ev.push({ t:'roundStart', round:r, hp:s.maxHp, itemsPerLoad:ROUNDS[r].items });
    newLoad(s, ev);
    ev.push({ t:'turn', who:s.turn });
  }

  /* ---- 발사 이후: 사망 판정 → 턴 이양(수갑) → 탄 소진 시 재장전 ---- */
  function afterShot(s, ev, actorId, keepTurn){
    if (s.mode === 'pvp'){ // PvP: 3판 2선승. 부활 없음
      const dead = IDS.find(id => s.players[id].hp <= 0);
      if (dead){
        const winner = other(dead); s.wins[winner]++;
        if (s.wins[winner] >= 2 || s.round >= LAST_ROUND){ s.phase = 'matchOver'; ev.push({ t:'matchOver', winner, wins:{ ...s.wins } }); }
        else { s.phase = 'roundOver'; ev.push({ t:'roundEnd', winner, round:s.round, wins:{ ...s.wins } }); }
        return;
      }
    }
    if (s.players.player.hp <= 0){
      if (s.round < LAST_ROUND){ s.phase = 'down'; s.revives++; ev.push({ t:'playerDown', round:s.round }); }
      else { s.phase = 'gameOver'; ev.push({ t:'gameOver', round:s.round }); }
      return;
    }
    if (s.players.dealer.hp <= 0){
      if (s.round < LAST_ROUND){ s.phase = 'roundOver'; ev.push({ t:'roundWin', round:s.round }); }
      else { s.phase = 'victory'; ev.push({ t:'victory' }); }
      return;
    }
    let next = actorId;
    if (!keepTurn){
      const oppId = other(actorId), opp = s.players[oppId];
      if (opp.cuffed){ opp.cuffed = false; opp.cuffBroken = true; ev.push({ t:'skip', who:oppId }); next = actorId; }
      else { opp.cuffBroken = false; next = oppId; }
    }
    if (s.shells.length === 0){ newLoad(s, ev); next = s.turn; }
    s.turn = next; s.turnCount++;
    ev.push({ t:'turn', who:next });
  }

  function checkTurn(s, actor){
    if (s.phase !== 'playing') return '지금은 행동할 수 없다.';
    if (!IDS.includes(actor)) return '잘못된 행위자.';
    if (s.turn !== actor) return '아직 당신의 차례가 아니다.';
    if (!s.shells.length) return '총이 비어 있다.';
    return null;
  }

  /* ---- 단일 진입점: 모든 상태 변경은 여기서만 ---- */
  function apply(prev, action){
    const s = JSON.parse(JSON.stringify(prev));
    const ev = [];
    const fail = error => ({ ok:false, error, state:prev, events:[] });
    if (!action || typeof action.type !== 'string') return fail('잘못된 액션.');

    switch (action.type){
      case 'START_GAME': {
        if (s.phase !== 'idle') return fail('이미 시작된 게임.');
        if (action.name) s.players.player.name = String(action.name).slice(0, 10);
        if (action.oppName) s.players.dealer.name = String(action.oppName).slice(0, 10);
        startRound(s, ev, 1);
        break;
      }
      case 'NEXT_ROUND': {
        if (s.phase !== 'roundOver') return fail('라운드가 끝나지 않았다.');
        startRound(s, ev, s.round + 1);
        break;
      }
      case 'REMATCH': { // PvP 재대결
        if (s.phase !== 'matchOver') return fail('대결이 끝나지 않았다.');
        s.wins = { player:0, dealer:0 }; startRound(s, ev, 1);
        break;
      }
      case 'REVIVE': { // 라운드 I·II 사망 → 제세동기 부활, 라운드 I 부터 재시작
        if (s.phase !== 'down') return fail('부활할 상황이 아니다.');
        startRound(s, ev, 1);
        break;
      }
      case 'SHOOT': {
        const err = checkTurn(s, action.actor); if (err) return fail(err);
        if (action.target !== 'self' && action.target !== 'opponent') return fail('잘못된 대상.');
        const actor = s.players[action.actor];
        const targetId = action.target === 'self' ? action.actor : other(action.actor);
        const target = s.players[targetId];
        const shell = s.shells.shift(); s.spent.push(shell);
        s.knowledge = { player:null, dealer:null };
        const sawed = actor.saw; actor.saw = false;
        let damage = 0;
        if (shell === 'live'){ damage = sawed ? 2 : 1; target.hp = Math.max(0, target.hp - damage); }
        const extraTurn = action.target === 'self' && shell === 'blank';
        ev.push({ t:'shoot', actor:action.actor, target:targetId, self:action.target === 'self', shell, damage, sawed, hp:target.hp, extraTurn, shellsLeft:s.shells.length });
        afterShot(s, ev, action.actor, extraTurn);
        break;
      }
      case 'USE_ITEM': {
        const err = checkTurn(s, action.actor); if (err) return fail(err);
        const actor = s.players[action.actor], opp = s.players[other(action.actor)];
        const idx = action.index | 0, item = actor.items[idx];
        if (!item) return fail('그 칸엔 아무것도 없다.');
        const base = { t:'item', actor:action.actor, item, index:idx };
        switch (item){
          case 'magnifier': {
            actor.items.splice(idx, 1);
            s.knowledge[action.actor] = s.shells[0];
            ev.push({ ...base, reveal:s.shells[0], privateTo:action.actor, items:[...actor.items] });
            break;
          }
          case 'beer': {
            actor.items.splice(idx, 1);
            const ejected = s.shells.shift(); s.spent.push(ejected);
            s.knowledge = { player:null, dealer:null };
            ev.push({ ...base, ejected, items:[...actor.items], shellsLeft:s.shells.length });
            if (!s.shells.length){ newLoad(s, ev); ev.push({ t:'turn', who:s.turn }); }
            break;
          }
          case 'saw': {
            if (actor.saw) return fail('총열은 이미 잘려 있다.');
            actor.items.splice(idx, 1); actor.saw = true;
            ev.push({ ...base, items:[...actor.items] });
            break;
          }
          case 'cuffs': {
            if (opp.cuffed) return fail('상대는 이미 수갑에 묶여 있다.');
            if (opp.cuffBroken) return fail('방금 수갑이 풀렸다. 이번엔 다시 채울 수 없다.');
            actor.items.splice(idx, 1); opp.cuffed = true;
            ev.push({ ...base, target:opp.id, items:[...actor.items] });
            break;
          }
          case 'cigarette': {
            if (wiresCut(s, action.actor)) return fail('제세동기 전선이 끊어졌다. 담배로는 회복할 수 없다.');
            actor.items.splice(idx, 1);
            const before = actor.hp; actor.hp = Math.min(s.maxHp, actor.hp + 1);
            ev.push({ ...base, healed:actor.hp - before, hp:actor.hp, items:[...actor.items] });
            break;
          }
          default: return fail('알 수 없는 아이템.');
        }
        break;
      }
      default: return fail('알 수 없는 액션: ' + action.type);
    }
    return { ok:true, state:s, events:ev };
  }

  /* ---- 시점별 공개 정보 ---- */
  function viewFor(s, viewer){
    return {
      phase:s.phase, round:s.round, maxHp:s.maxHp, turn:s.turn, seed:s.seed, loadNo:s.loadNo, mode:s.mode, wins:{ ...s.wins },
      shellsLeft:s.shells.length, loadInfo:{ ...s.loadInfo }, spent:[...s.spent],
      known:s.knowledge[viewer] || null,
      players:JSON.parse(JSON.stringify(s.players)),
      wiresCut:{ player:wiresCut(s, 'player'), dealer:wiresCut(s, 'dealer') }
    };
  }
  function filterEvent(e, viewer){
    if (e.privateTo && e.privateTo !== viewer){ const c = { ...e }; delete c.reveal; return c; }
    return e;
  }
  /** 해당 액션이 지금 합법인지 (UI 버튼 활성화/서버 검증용) */
  const isLegal = (s, action) => apply(s, action).ok;

  return { ROUNDS, MAX_SLOTS, ITEMS, ITEM_IDS, createState, apply, viewFor, filterEvent, isLegal, other };
})();

/* ==========================================================================
 * 2) DealerAI — 컨트롤러. viewFor(state,'dealer') 로 공개 정보만 보고 액션을 고른다.
 *    온라인 대전에서는 이 자리를 원격 플레이어 입력으로 교체하면 된다.
 * ========================================================================== */
const DealerAI = {
  decide(v, rnd = Math.random){
    const me = v.players.dealer, opp = v.players.player, n = v.shellsLeft;
    const liveLeft = v.loadInfo.live - v.spent.filter(x => x === 'live').length;
    const blankLeft = n - liveLeft;
    let known = v.known;
    if (!known){ if (liveLeft <= 0) known = 'blank'; else if (blankLeft <= 0) known = 'live'; }
    const p = known === 'live' ? 1 : known === 'blank' ? 0 : liveLeft / n;
    const idx = k => me.items.indexOf(k);
    const use = k => ({ type:'USE_ITEM', actor:'dealer', index:idx(k) });
    const shoot = target => ({ type:'SHOOT', actor:'dealer', target });
    const wires = v.round === 3 && me.hp <= 2;

    // 1. 체력이 깎였으면 담배 우선
    if (idx('cigarette') >= 0 && me.hp < v.maxHp && !wires) return use('cigarette');
    // 2. 모르면 돋보기
    if (!known && idx('magnifier') >= 0) return use('magnifier');
    // 3. 공포탄 확정 → 자신에게 쏴서 추가 턴
    if (p === 0) return shoot('self');
    // 4. 애매하면 맥주로 한 발 버리기
    if (p < 1 && p <= 0.6 && n >= 2 && idx('beer') >= 0) return use('beer');
    // 5. 실탄 가능성이 높으면 공격 세팅
    if (p >= 0.5){
      if (idx('cuffs') >= 0 && n >= 2 && !opp.cuffed && !opp.cuffBroken) return use('cuffs');
      if (idx('saw') >= 0 && !me.saw && (p === 1 || (p >= 0.66 && opp.hp <= 2))) return use('saw');
      if (p > 0.5 || rnd() < 0.5) return shoot('opponent');
      return shoot('self');
    }
    return shoot('self');
  }
};
/*ENGINE-END*/
if (typeof module !== 'undefined' && module.exports) module.exports = { GameEngine, DealerAI };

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
  const ITEM_IDS = ['magnifier','beer','saw','cuffs','cigarette',
    // 오리지널 추가 아이템 (원작에 없음) — 철판 앞치마는 3인 이상 전용이라 제외
    'stethoscope','chalk','shake','bandage','sedative','voodoo','pact'];
  const ITEMS = {
    magnifier:{ name:'돋보기', desc:'약실의 다음 한 발이 실탄인지 공포탄인지 확인한다.' },
    beer:     { name:'맥주',   desc:'다음 탄 1발을 펌프로 배출하고 무엇이었는지 공개한다.' },
    saw:      { name:'핸드쏘', desc:'총열을 잘라 이번 발사의 실탄 피해를 2로 만든다.' },
    cuffs:    { name:'수갑',   desc:'상대의 다음 턴 1회를 건너뛰게 한다.' },
    cigarette:{ name:'담배',   desc:'체력을 1 회복한다. (최대치 초과 불가)' },
    stethoscope:{ name:'청진기', desc:'탄창의 맨 마지막 탄을 알려준다. (남은 탄 3발 이상)' },
    chalk:{ name:'분필',       desc:'다음 3발 중 실탄이 몇 발인지 알려준다. 순서는 모른다.' },
    shake:{ name:'흔들기',     desc:'남은 탄의 순서를 다시 섞는다. 서로 알아낸 정보가 사라진다.' },
    bandage:{ name:'붕대',     desc:'다음 내 차례가 시작될 때 체력 +1. 그 전에 실탄을 맞으면 취소. 전선이 끊겨도 듣는다.' },
    sedative:{ name:'진정제',  desc:'상대는 다음 차례에 아이템을 쓸 수 없다.' },
    voodoo:{ name:'저주 인형', desc:'이번 탄창에서 내가 실탄을 맞으면 상대도 1 피해. (상대는 1 아래로 안 내려감)' },
    pact:{ name:'피의 계약서', desc:'체력 1을 바치고 무작위 아이템 2개를 받는다. (체력 2 이상)' }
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
    return { id, name, hp:0, items:[], saw:false, cuffed:false, cuffBroken:false, bandage:false, sedated:false, voodoo:false };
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
    for (const id of IDS){ const p = s.players[id]; p.saw = false; p.cuffed = false; p.cuffBroken = false; p.voodoo = false; }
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
    for (const id of IDS){ const p = s.players[id]; Object.assign(p, { hp:s.maxHp, items:[], bandage:false, sedated:false, voodoo:false }); }
    ev.push({ t:'roundStart', round:r, hp:s.maxHp, itemsPerLoad:ROUNDS[r].items });
    newLoad(s, ev);
    ev.push({ t:'turn', who:s.turn });
  }

  /* ---- 발사 이후: 사망 판정 → 턴 이양(수갑) → 탄 소진 시 재장전 ---- */
  /** 차례가 다른 사람에게 넘어갈 때: 끝난 사람의 진정제 해제, 시작하는 사람의 붕대 회복 */
  function turnChange(s, ev, prev, next){
    if (prev === next) return;
    if (s.players[prev]) s.players[prev].sedated = false;
    const np = s.players[next];
    if (np && np.bandage){
      np.bandage = false; const b = np.hp; np.hp = Math.min(s.maxHp, np.hp + 1);
      ev.push({ t:'bandage', who:next, healed:np.hp - b, hp:np.hp });
    }
  }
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
    turnChange(s, ev, actorId, next);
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
        let damage = 0, bandageLost = false;
        if (shell === 'live'){
          damage = sawed ? 2 : 1; target.hp = Math.max(0, target.hp - damage);
          if (target.bandage){ target.bandage = false; bandageLost = true; } // 붕대 취소
        }
        const extraTurn = action.target === 'self' && shell === 'blank';
        ev.push({ t:'shoot', actor:action.actor, target:targetId, self:action.target === 'self', shell, damage, sawed, hp:target.hp, extraTurn, bandageLost, shellsLeft:s.shells.length });
        if (damage > 0 && target.voodoo){ // 저주 인형: 맞은 사람이 쥐고 있었으면 상대도 1 피해 (1 아래로는 안 내려감)
          target.voodoo = false; const vic = s.players[other(targetId)];
          if (vic.hp > 1){ vic.hp -= 1; ev.push({ t:'voodoo', from:targetId, to:vic.id, hp:vic.hp }); }
        }
        afterShot(s, ev, action.actor, extraTurn);
        break;
      }
      case 'USE_ITEM': {
        const err = checkTurn(s, action.actor); if (err) return fail(err);
        const actor = s.players[action.actor], opp = s.players[other(action.actor)];
        const idx = action.index | 0, item = actor.items[idx];
        if (!item) return fail('그 칸엔 아무것도 없다.');
        if (actor.sedated) return fail('진정제에 취해 이번 차례엔 아이템을 쓸 수 없다.');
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
            if (!s.shells.length){ newLoad(s, ev); turnChange(s, ev, action.actor, s.turn); ev.push({ t:'turn', who:s.turn }); }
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
          case 'stethoscope': {
            if (s.shells.length < 3) return fail('남은 탄이 3발 미만이라 청진기로 들을 게 없다.');
            actor.items.splice(idx, 1);
            const i = s.shells.length - 1;
            ev.push({ ...base, pos:i + 1, reveal:s.shells[i], privateTo:action.actor, items:[...actor.items] });
            break;
          }
          case 'chalk': {
            actor.items.splice(idx, 1);
            const k = Math.min(3, s.shells.length), cnt = s.shells.slice(0, k).filter(x => x === 'live').length;
            ev.push({ ...base, of:k, count:cnt, privateTo:action.actor, items:[...actor.items] });
            break;
          }
          case 'shake': {
            if (s.shells.length < 2) return fail('한 발뿐이라 흔들어도 소용없다.');
            actor.items.splice(idx, 1);
            for (let i = s.shells.length - 1; i > 0; i--){ const j = Math.floor(rand(s) * (i + 1)); [s.shells[i], s.shells[j]] = [s.shells[j], s.shells[i]]; }
            s.knowledge = { player:null, dealer:null };
            ev.push({ ...base, items:[...actor.items] });
            break;
          }
          case 'bandage': {
            if (actor.bandage) return fail('이미 붕대를 감았다.');
            actor.items.splice(idx, 1); actor.bandage = true;
            ev.push({ ...base, items:[...actor.items] });
            break;
          }
          case 'sedative': {
            if (opp.sedated) return fail('상대는 이미 진정제에 취해 있다.');
            actor.items.splice(idx, 1); opp.sedated = true;
            ev.push({ ...base, target:opp.id, items:[...actor.items] });
            break;
          }
          case 'voodoo': {
            if (actor.voodoo) return fail('이미 저주 인형을 쥐고 있다.');
            actor.items.splice(idx, 1); actor.voodoo = true;
            ev.push({ ...base, target:opp.id, items:[...actor.items] });
            break;
          }
          case 'pact': {
            if (actor.hp < 2) return fail('체력이 2 이상이어야 계약할 수 있다.');
            actor.items.splice(idx, 1); actor.hp -= 1;
            const added = []; let dropped = 0;
            for (let i = 0; i < 2; i++){ const it = ITEM_IDS[Math.floor(rand(s) * ITEM_IDS.length)]; if (actor.items.length < MAX_SLOTS){ actor.items.push(it); added.push(it); } else dropped++; }
            ev.push({ ...base, hp:actor.hp, added, dropped, items:[...actor.items] });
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
    if (e.privateTo && e.privateTo !== viewer){ const c = { ...e }; delete c.reveal; delete c.pos; delete c.count; return c; }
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

    // 0. 진정제에 취했으면 아이템 없이 판단
    if (me.sedated){
      if (p === 0) return shoot('self');
      return (p > 0.5 || (p === 0.5 && rnd() < 0.5)) ? shoot('opponent') : shoot('self');
    }
    // 1. 체력이 깎였으면 담배 우선 (전선이 끊겼으면 붕대)
    if (idx('cigarette') >= 0 && me.hp < v.maxHp && !wires) return use('cigarette');
    if (idx('bandage') >= 0 && !me.bandage && me.hp < v.maxHp) return use('bandage');
    if (idx('pact') >= 0 && me.hp >= 3 && me.items.length <= 5) return use('pact');
    if (idx('voodoo') >= 0 && !me.voodoo) return use('voodoo');
    if (idx('sedative') >= 0 && !opp.sedated && opp.items.length) return use('sedative');
    if (!known && idx('chalk') >= 0 && rnd() < 0.5) return use('chalk');
    if (idx('stethoscope') >= 0 && n >= 3 && rnd() < 0.3) return use('stethoscope');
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

/* ==========================================================================
 * MPEngine — 원작 멀티플레이 규칙 (2~4인, 서버 권위)
 * --------------------------------------------------------------------------
 *  - 좌석 id: 's0'..'s3' (테이블 시계 방향 순서 = order)
 *  - 라운드마다 체력 2~6 랜덤(전원 동일), 기본 3라운드, 라운드는 마지막 생존자가 승리
 *  - 아이템: 돋보기·맥주·담배·핸드쏘·인버터·아드레날린·대포폰 + 멀티 전용 재머·리모컨
 *    (수갑·상한 약은 멀티에 없음). 슬롯 8칸.
 *  - 재머: 지정한 상대의 다음 차례를 건너뜀, 재장전되면 풀림 / 리모컨: 턴 방향 반전
 *  - 대포폰: 남은 탄 3발 이상일 때만, 약실 다음부터의 무작위 한 발을 알려줌
 *  - 아드레날린: 다른 사람(죽은 사람 포함)의 아이템 하나를 빼앗아 즉시 사용, 아드레날린은 못 뺏음
 *  - 죽은 사람은 그 라운드 동안 차례가 없고 아이템을 받지 않는다(가진 아이템은 남음)
 * ========================================================================== */
const MPEngine = (() => {
  const MAX_SLOTS = 8, ROUNDS = 3;
  const ITEM_IDS = ['magnifier','beer','cigarette','saw','inverter','adrenaline','phone','jammer','remote',
    // 오리지널 추가 아이템 (원작에 없음)
    'stethoscope','chalk','shake','apron','bandage','sedative','voodoo','pact'];
  const PLUS_3P = ['apron']; // 3인 이상 판에서만 나오는 아이템
  const ITEMS = {
    magnifier: { name:'돋보기',   desc:'약실의 다음 한 발을 확인한다.' },
    beer:      { name:'맥주',     desc:'다음 탄 1발을 배출하고 무엇이었는지 공개한다.' },
    cigarette: { name:'담배',     desc:'체력을 1 회복한다. (최대치 초과 불가)' },
    saw:       { name:'핸드쏘',   desc:'이번 발사의 실탄 피해를 2로 만든다.' },
    inverter:  { name:'인버터',   desc:'약실의 탄을 실탄↔공포탄으로 뒤집는다.' },
    adrenaline:{ name:'아드레날린', desc:'다른 사람의 아이템 하나를 빼앗아 즉시 쓴다. (아드레날린은 못 뺏음)' },
    phone:     { name:'대포폰',   desc:'앞으로 나올 탄 중 무작위 한 발의 순번과 종류를 알려준다. (남은 탄 3발 이상)' },
    jammer:    { name:'재머',     desc:'지정한 상대의 다음 차례를 건너뛰게 한다. (재장전 시 해제)' },
    remote:    { name:'리모컨',   desc:'턴이 도는 방향을 반대로 바꾼다.' },
    stethoscope:{ name:'청진기',  desc:'탄창의 맨 마지막 탄을 알려준다. (남은 탄 3발 이상)' },
    chalk:     { name:'분필',     desc:'다음 3발 중 실탄이 몇 발인지 알려준다. 순서는 모른다.' },
    shake:     { name:'흔들기',   desc:'남은 탄의 순서를 다시 섞는다. 모두가 알아낸 정보가 사라진다.' },
    apron:     { name:'철판 앞치마', desc:'이번 탄창 동안 나를 맞히는 첫 실탄의 피해를 1 줄인다. (3인 이상)' },
    bandage:   { name:'붕대',     desc:'다음 내 차례가 시작될 때 체력 +1. 그 전에 실탄을 맞으면 취소.' },
    sedative:  { name:'진정제',   desc:'고른 상대는 다음 차례에 아이템을 쓸 수 없다.' },
    voodoo:    { name:'저주 인형', desc:'이번 탄창에서 내가 실탄을 맞으면 고른 상대도 1 피해. (상대는 1 아래로 안 내려감)' },
    pact:      { name:'피의 계약서', desc:'체력 1을 바치고 무작위 아이템 2개를 받는다. (체력 2 이상)' }
  };
  function rand(s){ s.rng = (s.rng + 0x6D2B79F5) | 0; let t = s.rng; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
  const randInt = (s, a, b) => a + Math.floor(rand(s) * (b - a + 1));
  const P = (s, id) => s.players.find(p => p.id === id);
  const alive = s => s.players.filter(p => p.alive);

  function createState({ seed, names = [], bots = [] } = {}){
    const sd = (seed == null ? (Date.now() ^ (Math.random() * 1e9)) : seed) >>> 0;
    const players = names.slice(0, 4).map((n, i) => ({ id:'s' + i, name:String(n || ('P' + (i + 1))).slice(0, 10), bot:!!bots[i], hp:0, items:[], saw:false, jammed:false, alive:true, wins:0, apron:false, bandage:false, sedated:false, voodoo:null }));
    return { v:1, mode:'mp', seed:sd, rng:sd | 0, phase:'idle', round:0, rounds:ROUNDS, maxHp:0, dir:1, turn:null, shells:[], loadInfo:{ live:0, blank:0 }, loadNo:0, spent:[], knowledge:{}, players, lastWinner:null };
  }
  /** dir 방향으로 다음 살아 있는 좌석 */
  function nextAlive(s, fromId){
    const n = s.players.length; let i = s.players.findIndex(p => p.id === fromId);
    for (let k = 0; k < n; k++){ i = (i + s.dir + n) % n; if (s.players[i].alive) return s.players[i].id; }
    return fromId;
  }
  function shiftKnowledge(s){
    for (const id in s.knowledge) s.knowledge[id] = s.knowledge[id].map(k => ({ i:k.i - 1, t:k.t })).filter(k => k.i >= 0);
  }
  function know(s, id, i, t){ const a = (s.knowledge[id] = (s.knowledge[id] || []).filter(k => k.i !== i)); a.push({ i, t }); }

  function pickItem(s){
    const pool = s.players.length >= 3 ? ITEM_IDS : ITEM_IDS.filter(x => !PLUS_3P.includes(x));
    return pool[Math.floor(rand(s) * pool.length)];
  }
  function newLoad(s, ev){
    const total = randInt(s, 2, 8);
    let live = Math.max(1, Math.min(total - 1, Math.round(total / 2 + (rand(s) - .5) * 2)));
    const shells = Array(live).fill('live').concat(Array(total - live).fill('blank'));
    for (let i = shells.length - 1; i > 0; i--){ const j = Math.floor(rand(s) * (i + 1)); [shells[i], shells[j]] = [shells[j], shells[i]]; }
    s.shells = shells; s.loadInfo = { live, blank:total - live }; s.spent = []; s.loadNo++; s.knowledge = {};
    for (const p of s.players){ p.saw = false; p.jammed = false; p.apron = false; p.voodoo = null; } // 재머·앞치마·저주 인형은 재장전 시 해제
    ev.push({ t:'load', live, blank:total - live, loadNo:s.loadNo });
    const n = randInt(s, 1, 4);
    for (const p of alive(s)){
      const added = []; let dropped = 0;
      for (let i = 0; i < n; i++){ const it = pickItem(s); if (p.items.length < MAX_SLOTS){ p.items.push(it); added.push(it); } else dropped++; }
      ev.push({ t:'items', who:p.id, added, dropped, items:[...p.items] });
    }
  }
  function startRound(s, ev, r){
    s.round = r; s.maxHp = randInt(s, 2, 6); s.phase = 'playing'; s.dir = 1;
    for (const p of s.players){ Object.assign(p, { hp:s.maxHp, items:[], alive:true, saw:false, jammed:false, apron:false, bandage:false, sedated:false, voodoo:null }); }
    ev.push({ t:'roundStart', round:r, hp:s.maxHp });
    newLoad(s, ev);
    s.turn = s.players[(r - 1) % s.players.length].id; // 라운드마다 선공 좌석을 한 칸씩 돌림
    ev.push({ t:'turn', who:s.turn, dir:s.dir });
  }
  function endCheck(s, ev){
    const al = alive(s);
    if (al.length > 1) return false;
    const w = al[0] || s.players[0]; w.wins++; s.lastWinner = w.id;
    const wins = Object.fromEntries(s.players.map(p => [p.id, p.wins]));
    if (s.round >= s.rounds){
      const best = Math.max(...s.players.map(p => p.wins));
      const top = s.players.filter(p => p.wins === best);
      const champ = top.length === 1 ? top[0] : w; // 동률이면 마지막 라운드 승자
      s.phase = 'matchOver'; ev.push({ t:'matchOver', winner:champ.id, roundWinner:w.id, wins });
    } else { s.phase = 'roundOver'; ev.push({ t:'roundEnd', winner:w.id, round:s.round, wins }); }
    return true;
  }
  /** 차례 넘기기: 재머에 걸린 사람은 한 번 건너뛴다 */
  function advance(s, ev, fromId, keep){
    if (!keep){ const f = P(s, fromId); if (f) f.sedated = false; } // 진정제는 그 사람 차례가 끝나면 풀린다
    let next = keep ? fromId : nextAlive(s, fromId);
    let guard = 0;
    while (!keep && guard++ < 8){
      const p = P(s, next);
      if (!p.jammed || next === fromId) break;
      p.jammed = false; ev.push({ t:'skip', who:next }); next = nextAlive(s, next);
    }
    if (!s.shells.length) newLoad(s, ev);
    s.turn = next;
    const np = P(s, next);
    if (!keep && np.bandage){ // 붕대: 다음 내 차례가 시작될 때 회복
      np.bandage = false; const b = np.hp; np.hp = Math.min(s.maxHp, np.hp + 1);
      ev.push({ t:'bandage', who:next, healed:np.hp - b, hp:np.hp });
    }
    ev.push({ t:'turn', who:next, dir:s.dir });
  }

  /** 아이템 효과(아드레날린으로 뺏은 아이템도 여기로). 성공 시 null, 실패 시 오류 문자열 */
  function effect(s, ev, actor, item, prm, base){
    const me = P(s, actor);
    switch (item){
      case 'magnifier': know(s, actor, 0, s.shells[0]); ev.push({ ...base, reveal:s.shells[0], privateTo:actor }); return null;
      case 'beer': {
        const ej = s.shells.shift(); s.spent.push(ej); shiftKnowledge(s);
        ev.push({ ...base, ejected:ej, shellsLeft:s.shells.length });
        if (!s.shells.length){ newLoad(s, ev); ev.push({ t:'turn', who:actor, dir:s.dir }); }
        return null;
      }
      case 'cigarette': { const b = me.hp; me.hp = Math.min(s.maxHp, me.hp + 1); ev.push({ ...base, healed:me.hp - b, hp:me.hp }); return null; }
      case 'saw': if (me.saw) return '총열은 이미 잘려 있다.'; me.saw = true; ev.push(base); return null;
      case 'inverter': {
        s.shells[0] = s.shells[0] === 'live' ? 'blank' : 'live';
        for (const id in s.knowledge) s.knowledge[id] = s.knowledge[id].map(k => k.i === 0 ? { i:0, t:s.shells[0] } : k);
        ev.push(base); return null;
      }
      case 'phone': {
        if (s.shells.length < 3) return '남은 탄이 3발 미만이라 대포폰이 통하지 않는다.';
        const i = randInt(s, 1, s.shells.length - 1); know(s, actor, i, s.shells[i]);
        ev.push({ ...base, pos:i + 1, reveal:s.shells[i], privateTo:actor }); return null;
      }
      case 'jammer': {
        const t = prm && P(s, prm.target);
        if (!t || t.id === actor || !t.alive) return '재머를 걸 상대를 골라라.';
        if (t.jammed) return '그 상대는 이미 재머에 걸려 있다.';
        t.jammed = true; ev.push({ ...base, target:t.id }); return null;
      }
      case 'remote': {
        if (alive(s).length < 3) return '두 명만 남아서 방향을 바꿔도 소용없다.';
        s.dir *= -1; ev.push({ ...base, dir:s.dir }); return null;
      }
      case 'stethoscope': {
        if (s.shells.length < 3) return '남은 탄이 3발 미만이라 청진기로 들을 게 없다.';
        const i = s.shells.length - 1; know(s, actor, i, s.shells[i]);
        ev.push({ ...base, pos:i + 1, reveal:s.shells[i], privateTo:actor }); return null;
      }
      case 'chalk': {
        const k = Math.min(3, s.shells.length), cnt = s.shells.slice(0, k).filter(x => x === 'live').length;
        ev.push({ ...base, of:k, count:cnt, privateTo:actor }); return null;
      }
      case 'shake': {
        if (s.shells.length < 2) return '한 발뿐이라 흔들어도 소용없다.';
        for (let i = s.shells.length - 1; i > 0; i--){ const j = Math.floor(rand(s) * (i + 1)); [s.shells[i], s.shells[j]] = [s.shells[j], s.shells[i]]; }
        s.knowledge = {}; ev.push(base); return null;
      }
      case 'apron': if (me.apron) return '이미 앞치마를 둘렀다.'; me.apron = true; ev.push(base); return null;
      case 'bandage': if (me.bandage) return '이미 붕대를 감았다.'; me.bandage = true; ev.push(base); return null;
      case 'sedative': {
        const t = prm && P(s, prm.target);
        if (!t || t.id === actor || !t.alive) return '진정제를 놓을 상대를 골라라.';
        if (t.sedated) return '그 상대는 이미 진정제에 취해 있다.';
        t.sedated = true; ev.push({ ...base, target:t.id }); return null;
      }
      case 'voodoo': {
        if (me.voodoo) return '이미 저주 인형을 쥐고 있다.';
        const t = prm && P(s, prm.target);
        if (!t || t.id === actor || !t.alive) return '저주를 걸 상대를 골라라.';
        me.voodoo = t.id; ev.push({ ...base, target:t.id }); return null;
      }
      case 'pact': {
        if (me.hp < 2) return '체력이 2 이상이어야 계약할 수 있다.';
        me.hp -= 1; const added = []; let dropped = 0;
        for (let i = 0; i < 2; i++){ const it = pickItem(s); if (me.items.length < MAX_SLOTS){ me.items.push(it); added.push(it); } else dropped++; }
        ev.push({ ...base, hp:me.hp, added, dropped, items:[...me.items] }); return null;
      }
    }
    return '알 수 없는 아이템.';
  }

  function apply(prev, a){
    const s = JSON.parse(JSON.stringify(prev)); const ev = [];
    const fail = error => ({ ok:false, error, state:prev, events:[] });
    if (!a || typeof a.type !== 'string') return fail('잘못된 액션.');
    const turnCheck = () => {
      if (s.phase !== 'playing') return '지금은 행동할 수 없다.';
      if (s.turn !== a.actor) return '아직 당신의 차례가 아니다.';
      if (!s.shells.length) return '총이 비어 있다.';
      return null;
    };
    switch (a.type){
      case 'START_GAME': if (s.phase !== 'idle' || s.players.length < 2) return fail('시작할 수 없다.'); startRound(s, ev, 1); break;
      case 'NEXT_ROUND': if (s.phase !== 'roundOver') return fail('라운드가 끝나지 않았다.'); startRound(s, ev, s.round + 1); break;
      case 'REMATCH': if (s.phase !== 'matchOver') return fail('대결이 끝나지 않았다.'); for (const p of s.players) p.wins = 0; startRound(s, ev, 1); break;
      case 'SHOOT': {
        const e = turnCheck(); if (e) return fail(e);
        const me = P(s, a.actor), tg = P(s, a.target);
        if (!tg || !tg.alive) return fail('살아 있는 대상을 골라라.');
        const shell = s.shells.shift(); s.spent.push(shell); shiftKnowledge(s);
        const sawed = me.saw; me.saw = false;
        let damage = 0, apron = false, bandageLost = false;
        if (shell === 'live'){
          damage = sawed ? 2 : 1;
          if (tg.apron){ tg.apron = false; apron = true; damage -= 1; }          // 철판 앞치마
          tg.hp = Math.max(0, tg.hp - damage);
          if (damage > 0 && tg.bandage){ tg.bandage = false; bandageLost = true; } // 붕대 취소
        }
        const self = tg.id === me.id, extraTurn = self && shell === 'blank';
        ev.push({ t:'shoot', actor:me.id, target:tg.id, self, shell, damage, sawed, hp:tg.hp, extraTurn, apron, bandageLost, shellsLeft:s.shells.length });
        if (damage > 0 && tg.voodoo){ // 저주 인형: 내가 맞으면 묶어 둔 상대도 1 피해 (1 아래로는 안 내려감)
          const vic = P(s, tg.voodoo); tg.voodoo = null;
          if (vic && vic.alive && vic.hp > 1){ vic.hp -= 1; ev.push({ t:'voodoo', from:tg.id, to:vic.id, hp:vic.hp }); }
        }
        if (tg.hp <= 0){ tg.alive = false; tg.jammed = false; ev.push({ t:'death', who:tg.id }); }
        if (endCheck(s, ev)) break;
        advance(s, ev, me.id, extraTurn && me.alive);
        break;
      }
      case 'USE_ITEM': {
        const e = turnCheck(); if (e) return fail(e);
        const me = P(s, a.actor), idx = a.index | 0, item = me.items[idx];
        if (!item) return fail('그 칸엔 아무것도 없다.');
        if (me.sedated) return fail('진정제에 취해 이번 차례엔 아이템을 쓸 수 없다.');
        if (item === 'adrenaline'){
          const st = a.steal || {}, from = P(s, st.from);
          if (!from || from.id === me.id) return fail('아이템을 빼앗을 사람을 골라라.');
          const sIdx = st.index | 0, stolen = from.items[sIdx];
          if (!stolen) return fail('그 사람에게 그 아이템이 없다.');
          if (stolen === 'adrenaline') return fail('아드레날린은 빼앗을 수 없다.');
          const trial = JSON.parse(JSON.stringify(s)); // 효과가 불가능하면 아드레날린도 소모하지 않는다
          const tme = P(trial, me.id); tme.items.splice(idx, 1); P(trial, from.id).items.splice(sIdx, 1);
          const tev = [{ t:'steal', actor:me.id, from:from.id, item:stolen, index:sIdx, items:[...tme.items], fromItems:[...P(trial, from.id).items] }];
          const err = effect(trial, tev, me.id, stolen, st, { t:'item', actor:me.id, item:stolen, stolen:true, items:[...tme.items] });
          if (err) return fail(err);
          return { ok:true, state:trial, events:tev };
        }
        const base = { t:'item', actor:me.id, item, index:idx, items:me.items.filter((_, i) => i !== idx) };
        const trial = JSON.parse(JSON.stringify(s)); P(trial, me.id).items.splice(idx, 1);
        const err = effect(trial, ev, me.id, item, a, base);
        if (err) return fail(err);
        return { ok:true, state:trial, events:ev };
      }
      default: return fail('알 수 없는 액션.');
    }
    return { ok:true, state:s, events:ev };
  }

  function viewFor(s, viewer){
    return {
      mode:'mp', me:viewer, phase:s.phase, round:s.round, rounds:s.rounds, maxHp:s.maxHp, dir:s.dir, turn:s.turn, loadNo:s.loadNo, seed:s.seed,
      shellsLeft:s.shells.length, loadInfo:{ ...s.loadInfo }, spent:[...s.spent],
      known:(s.knowledge[viewer] || []).map(k => ({ ...k })),
      players:JSON.parse(JSON.stringify(s.players))
    };
  }
  function filterEvent(e, viewer){
    if (e.privateTo && e.privateTo !== viewer){ const c = { ...e }; delete c.reveal; delete c.pos; delete c.count; return c; }
    return e;
  }
  return { ITEMS, ITEM_IDS, MAX_SLOTS, createState, apply, viewFor, filterEvent, nextAlive };
})();

/* 멀티 봇 — 공개 정보(viewFor)만 보고 판단 */
const MPBot = {
  decide(v, rnd = Math.random){
    const me = v.players.find(p => p.id === v.me);
    const opps = v.players.filter(p => p.alive && p.id !== me.id);
    const n = v.shellsLeft, liveLeft = v.loadInfo.live - v.spent.filter(x => x === 'live').length;
    const k0 = v.known.find(k => k.i === 0);
    let known = k0 ? k0.t : liveLeft <= 0 ? 'blank' : liveLeft >= n ? 'live' : null;
    const p = known === 'live' ? 1 : known === 'blank' ? 0 : liveLeft / n;
    const idx = k => me.items.indexOf(k);
    const use = (k, extra) => ({ type:'USE_ITEM', actor:me.id, index:idx(k), ...(extra || {}) });
    // 쏠 상대는 살아 있는 상대 중 무작위 1명 (체력 낮은 사람만 노리지 않는다)
    const target = opps[Math.floor(rnd() * opps.length)];
    const shoot = t => ({ type:'SHOOT', actor:me.id, target:t });
    const has = k => !me.sedated && idx(k) >= 0;
    if (me.sedated){ // 진정제: 아이템 없이 쏘기만
      if (p === 0) return shoot(me.id);
      return (p > .5 || (p === .5 && rnd() < .5)) ? shoot(target.id) : shoot(me.id);
    }
    if (idx('cigarette') >= 0 && me.hp < v.maxHp) return use('cigarette');
    if (has('bandage') && !me.bandage && me.hp < v.maxHp) return use('bandage');
    if (has('apron') && !me.apron) return use('apron');
    if (has('pact') && me.hp >= 3 && me.items.length <= 5) return use('pact');
    if (has('voodoo') && !me.voodoo) return use('voodoo', { target:target.id });
    if (has('sedative')){ const c = opps.filter(o => !o.sedated); if (c.length) return use('sedative', { target:c[Math.floor(rnd() * c.length)].id }); }
    if (!known && has('chalk') && rnd() < .5) return use('chalk');
    if (has('stethoscope') && n >= 3 && rnd() < .4) return use('stethoscope');
    if (!known && idx('magnifier') >= 0) return use('magnifier');
    if (known === 'blank' && idx('inverter') >= 0) return use('inverter');
    if (p === 0) return shoot(me.id);
    if (!known && n >= 3 && idx('phone') >= 0) return use('phone');
    if (p < 1 && p <= .5 && n >= 2 && idx('beer') >= 0) return use('beer');
    if (p >= .5){
      const free = opps.filter(o => !o.jammed);
      if (idx('jammer') >= 0 && free.length > 1){ const others = free.filter(o => o.id !== target.id), t = others[Math.floor(rnd() * others.length)] || free[0]; return use('jammer', { target:t.id }); }
      if (idx('saw') >= 0 && !me.saw && (p === 1 || (p >= .66 && target.hp <= 2))) return use('saw');
      if (p > .5 || rnd() < .5) return shoot(target.id);
    }
    return shoot(me.id);
  }
};

if (typeof module !== 'undefined' && module.exports) module.exports = { GameEngine, DealerAI, MPEngine, MPBot };

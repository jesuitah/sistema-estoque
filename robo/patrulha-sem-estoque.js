// PATRULHA: anúncio ATIVO no Mercado Livre sem a peça no nosso estoque.
//
// REGRA (definida pelo Matheus em 14/10/2026)
//
//   NÃO É FULL  ->  não pode estar ativo sem peça. Tem que PAUSAR.
//   É FULL      ->  pode estar ativo sem peça (a peça está no galpão do ML, não aqui).
//                   O que NÃO pode é o Envios Flex ligado — o Flex sai daqui, e daqui
//                   não tem peça. Tem que DESLIGAR O FLEX.
//
// POR QUE ISSO EXISTE
// Pôr um anúncio pausado numa promoção faz o ML REATIVAR o anúncio. Com a campanha de
// outubro (cerca de mil ativações em três dias) isso encheu as contas de anúncio ativo
// de peça que não existe. A aba de Promoções já foi travada pra não repetir; esta
// patrulha limpa o que já aconteceu e pega o que escapar por qualquer outro caminho.
//
// A FONTE DE VERDADE É A API DO MERCADO LIVRE, NÃO O NOSSO CACHE.
// O cache (ml_anuncios) serve pra escolher quem conferir — barato, uma consulta. Mas
// status, logística e Flex de cada candidato são lidos na API antes de qualquer
// decisão. Em 14/10/2026 uma lista montada só com o cache acusou 234 anúncios do Full
// como "sem peça" e fez o Matheus revisar tudo isso à toa.
//
// Rodar:  node robo/patrulha-sem-estoque.js            (só olha e escreve o relatório)
//         node robo/patrulha-sem-estoque.js --executar (enfileira pausa / desligar flex)

const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = 'https://pylkufhziohxvwbbaued.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || lerChaveDoSite();
const sb = createClient(SUPABASE_URL, SUPABASE_KEY);

const EXECUTAR = process.argv.includes('--executar');
const CONTAS = ['KMP', 'ERP', 'LTS'];

function lerChaveDoSite() {
  return require('./chave').chaveDoSupabase();
}

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

// Lê a tabela inteira, de mil em mil: o Supabase corta em 1000 por consulta.
async function tudo(tabela, colunas, filtro) {
  const linhas = [];
  for (let de = 0; ; de += 1000) {
    let q = sb.from(tabela).select(colunas).range(de, de + 999);
    if (filtro) q = filtro(q);
    const { data, error } = await q;
    if (error) throw new Error(`${tabela}: ${error.message}`);
    linhas.push(...data);
    if (data.length < 1000) break;
  }
  return linhas;
}

// "GAUSS: GI8027" -> um componente. "KIT: A: 1 + B: 2" -> dois. Falta um, falta o kit.
function componentes(bruto) {
  if (!bruto) return [];
  const resto = /^\s*KIT\s*:/i.test(bruto) ? bruto.replace(/^\s*KIT\s*:\s*/i, '') : bruto;
  return resto.split('+').map((p) => {
    const t = p.trim();
    const i = t.indexOf(':');
    if (i < 0) return null;
    return { marca: t.slice(0, i).trim().toUpperCase(), sku: t.slice(i + 1).trim().toUpperCase() };
  }).filter(Boolean);
}

// UM ANÚNCIO POR VEZ, não mais em lotes de 20.
//
// O Mercado Livre está desativando o `/items?ids=` (consulta em lote). Ele recusa com
// 403 "Resource deprecated", e não é sempre: medido em 23/11/2026, 8 de 40 lotes
// recusados — 1 em cada 5. A consulta individual, nos mesmos anúncios, passou 40 de 40.
//
// Esta função fazia `throw` na primeira recusa. Com 1 em 5 recusado e ~45 lotes por
// loja, a chance de terminar era de 0,009% — e de fato ela NÃO terminou nenhuma vez
// entre 10/11 e 23/11. Catorze dias sem pausar anúncio sem peça, que é justamente
// o que o Matheus percebeu vendendo peça que não tinha.
//
// Agora: um por vez, com 3 tentativas cada. Um anúncio que não dá pra ler não derruba
// mais a patrulha inteira — fica de fora e é contado no fim.
async function lerNoML(ids, accessToken, log = () => {}) {
  const achados = new Map();
  const naoLidos = [];
  const ATRIBS = 'id,title,status,available_quantity,shipping,price,user_product_id';

  for (const id of ids) {
    let b = null;
    for (let tentativa = 1; tentativa <= 3 && !b; tentativa++) {
      try {
        const r = await fetch(`https://api.mercadolibre.com/items/${id}?attributes=${ATRIBS}`,
          { headers: { Authorization: `Bearer ${accessToken}` } });
        if (r.ok) { b = await r.json(); break; }
        if (r.status === 404) break;                 // anúncio não existe mais
        if (tentativa < 3) await espera(tentativa * 700);
      } catch (_e) {
        if (tentativa < 3) await espera(tentativa * 700);
      }
    }
    if (!b) { naoLidos.push(id); continue; }

    const tags = b.shipping?.tags ?? [];

    // QUANTO TEM NO FULL, não "é Full".
    //
    // Era `logistic_type === 'fulfillment'`. O ML passou a separar os dois estoques
    // (o painel hoje mostra "Full: X un." e "Depósito: Y un."), e existe anúncio
    // marcado como fulfillment com ZERO no Full — conferido no MLB3605273145 em
    // 23/11/2026: meli_facility quantity 0, seller_warehouse 1.
    //
    // Nesses a peça sai DAQUI. A regra do Matheus é clara: só não pausa quem tem peça
    // no Full de verdade. Pela regra antiga, 7 anúncios sem peça escapavam da patrulha.
    let noFull = 0;
    let noDeposito = 0;   // "nosso depósito" no ML (seller_warehouse) — ver rodar()
    if (b.user_product_id) {
      for (let tentativa = 1; tentativa <= 3; tentativa++) {
        try {
          const r = await fetch(`https://api.mercadolibre.com/user-products/${b.user_product_id}/stock`,
            { headers: { Authorization: `Bearer ${accessToken}` } });
          if (r.ok) {
            const st = await r.json();
            for (const l of st.locations ?? []) {
              if (l.type === 'meli_facility') noFull = Number(l.quantity) || 0;
              if (l.type === 'seller_warehouse') noDeposito += Number(l.quantity) || 0;
            }
            break;
          }
          if (r.status === 404) break;
          if (tentativa < 3) await espera(tentativa * 700);
        } catch (_e) {
          if (tentativa < 3) await espera(tentativa * 700);
        }
      }
    }

    achados.set(b.id, {
      id: b.id,
      title: b.title,
      status: b.status,
      anunciadas: b.available_quantity,
      preco: b.price,
      // tem peça no galpão do ML? (quantidade, não a modalidade do anúncio)
      full: noFull > 0,
      unidadesNoFull: noFull,
      unidadesNoDeposito: noDeposito,
      // self_service_in = Envios Flex LIGADO (é o que o robô usa pra conferir).
      flex: tags.includes('self_service_in'),
    });
    await espera(90);
  }
  // Anúncio que não deu pra ler não some em silêncio: se um dia virar muitos, é sinal
  // de que o ML mexeu em outra coisa, e eu quero ver isso no log.
  if (naoLidos.length) log(`  ⚠ ${naoLidos.length} anúncio(s) não deu pra ler mesmo após 3 tentativas`);
  return achados;
}

async function enfileirar(conta, tipo, params, criadoPor) {
  // Nada em duplicidade: se já há tarefa pendente ou feita há pouco, não repete.
  const desde = new Date(Date.now() - 12 * 3600e3).toISOString();
  const { data: antigas } = await sb.from('ml_tarefas_robo')
    .select('status, concluido_em').eq('conta', conta).eq('tipo', tipo)
    .contains('params', { item_id: params.item_id }).order('id', { ascending: false }).limit(5);
  const jaCuidado = (antigas || []).some((t) =>
    t.status === 'pendente' || t.status === 'rodando'
    || (t.status === 'feito' && t.concluido_em && t.concluido_em > desde));
  if (jaCuidado) return false;

  const { error } = await sb.from('ml_tarefas_robo')
    .insert({ conta, tipo, status: 'pendente', criado_por: criadoPor, params });
  return !error;
}

async function rodar({ executar = EXECUTAR, log = console.log } = {}) {
  const estoque = await tudo('estoque', 'marca, sku, unidades');
  const saldo = new Map(estoque.map((e) =>
    [(e.marca || '').toUpperCase() + '|' + (e.sku || '').toUpperCase(), e.unidades]));

  const pausar = [];        // não é Full, está ativo, não temos a peça
  const desligarFlex = [];  // é Full, está ativo sem peça aqui, e o Flex está ligado

  for (const conta of CONTAS) {
    const { data: tk } = await sb.from('ml_tokens')
      .select('access_token, expires_at').eq('conta', conta).maybeSingle();
    if (!tk) { log(`${conta}: sem token, pulei`); continue; }
    if (new Date(tk.expires_at).getTime() < Date.now()) {
      log(`${conta}: token vencido — ele se renova sozinho a cada 5 min, tente de novo`);
      continue;
    }

    const anuncios = await tudo('ml_anuncios', 'item_id, seller_sku_bruto, status',
      (q) => q.eq('conta', conta));

    // Quem CONFERIR: tudo que o cache conhece e cujo SKU aponta peça zerada aqui.
    // Anúncio sem SKU legível fica de fora — não dá pra afirmar nada sobre ele.
    const candidatos = anuncios.filter((a) => {
      const comps = componentes(a.seller_sku_bruto);
      if (!comps.length) return false;
      return comps.some((c) => saldo.get(c.marca + '|' + c.sku) === 0);
    }).map((a) => a.item_id);

    if (!candidatos.length) { log(`${conta}: nada a conferir`); continue; }

    const noML = await lerNoML(candidatos, tk.access_token, log);
    const porId = new Map(anuncios.map((a) => [a.item_id, a]));

    let ativos = 0;
    for (const [id, m] of noML) {
      if (m.status !== 'active') continue;          // só interessa o que está no ar
      ativos++;
      const base = {
        conta, item_id: id, titulo: m.title, anunciadas: m.anunciadas, preco: m.preco,
        sku: porId.get(id)?.seller_sku_bruto ?? null,
        faltando: componentes(porId.get(id)?.seller_sku_bruto)
          .filter((c) => saldo.get(c.marca + '|' + c.sku) === 0)
          .map((c) => c.marca + ': ' + c.sku).join(' + '),
      };
      // Full com estoque "no nosso depósito" (seller_warehouse) também vai pro
      // ml-pausar-lote: ele NÃO pausa o Full, mas zera esse depósito — senão o comprador
      // de envio normal compra peça que não temos (HJ 240 / SCHADEK 10.235, 10/12/2026).
      if (!m.full || m.unidadesNoDeposito > 0) pausar.push(base);
      else if (m.flex) desligarFlex.push(base);
    }
    log(`${conta}: ${candidatos.length} conferidos no ML · ${ativos} ativos sem peça aqui`);
  }

  log(`\nPAUSAR (não é Full):        ${pausar.length}`);
  log(`DESLIGAR FLEX (é Full):     ${desligarFlex.length}`);

  const cab = ['acao', 'conta', 'item_id', 'titulo', 'anunciadas', 'preco', 'sku', 'faltando'];
  const linhas = [
    ...pausar.map((x) => ({ ...x, acao: 'pausar' })),
    ...desligarFlex.map((x) => ({ ...x, acao: 'desligar flex' })),
  ].map((l) => cab.map((c) => String(l[c] ?? '').replace(/;/g, ',')).join(';'));
  const destino = path.join(__dirname, '..', 'ativos-sem-estoque.csv');
  fs.writeFileSync(destino, '﻿' + [cab.join(';')].concat(linhas).join('\r\n'), 'utf8');
  log(`relatório: ${destino}`);

  if (!executar) {
    log('\n(só conferi — rode com --executar pra mandar pro robô)');
    return;
  }

  // PAUSAR É PELA API OFICIAL, NÃO PELO ROBÔ.
  //
  // A primeira versão enfileirava `pausar_anuncio` pro robô — e o robô não tem esse
  // executor: as 13 tarefas de 22/10/2026 teriam morrido com "tipo de tarefa
  // desconhecido". Só não morreram porque fui conferir antes de deixar rodar.
  //
  // Pausar o ML aceita por API (PUT status=paused), então não há motivo pra passar
  // pelo navegador. A Edge Function ml-pausar-lote já faz isso com a regra certa:
  // anúncio comum pausa, anúncio no Full NÃO pausa (a peça é do galpão do ML) e só
  // perde o Flex. O Flex continua sendo tarefa do robô, porque esse o ML recusa
  // por API ("shipping.tags is not modifiable").
  let n = 0;
  if (pausar.length) {
    const r = await fetch(`${SUPABASE_URL}/functions/v1/ml-pausar-lote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SUPABASE_KEY}`, apikey: SUPABASE_KEY,
        'Content-Type': 'application/json' },
      body: JSON.stringify({ itens: pausar.map((x) => ({ conta: x.conta, item_id: x.item_id })) }),
    });
    const j = await r.json().catch(() => ({}));
    n = (j.pausados || []).length;
    // O ML freia quem manda muitos de uma vez (local_rate_limited). Uma segunda
    // tentativa, depois de um respiro, resolveu os que sobraram no teste real.
    const sobraram = (j.recusados || []).filter((x) => /rate_limited/i.test(x.motivo || ''));
    if (sobraram.length) {
      await espera(20000);
      const r2 = await fetch(`${SUPABASE_URL}/functions/v1/ml-pausar-lote`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${SUPABASE_KEY}`, apikey: SUPABASE_KEY,
          'Content-Type': 'application/json' },
        body: JSON.stringify({ itens: sobraram.map((x) => ({ conta: x.conta, item_id: x.item_id })) }),
      });
      const j2 = await r2.json().catch(() => ({}));
      n += (j2.pausados || []).length;
    }
    for (const x of (j.recusados || [])) {
      if (!/rate_limited/i.test(x.motivo || '')) log(`  ! não pausou ${x.item_id}: ${x.motivo}`);
    }
  }
  let f = 0;
  for (const x of desligarFlex) {
    if (await enfileirar(x.conta, 'desligar_flex',
      { item_id: x.item_id, title: x.titulo }, 'patrulha-sem-estoque')) f++;
  }
  log(`\n${n} anúncio(s) pausado(s) · ${f} desligar Flex na fila do robô`);
  return { pausados: n, flexNaFila: f, destino };
}

module.exports = { rodar };

if (require.main === module) {
  rodar().then(
    () => { process.exitCode = 0; },
    (e) => { console.error('parou:', e.message); process.exitCode = 1; },
  );
}

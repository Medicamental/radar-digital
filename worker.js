function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders },
  });
}

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MiB

// Todos os disparos ficam num único documento: o plano gratuito do KV permite só 1.000 list()/dia,
// e listar a cada atualização da página esgotava a cota. get() tem cota de 100.000/dia.
const INDEX_KEY = 'index:campanhas';

const sortByDate = items => items.sort((a, b) => (b.data || '').localeCompare(a.data || ''));

async function legacyList(env) {
  const items = [];
  let cursor;
  do {
    const page = await env.CAMPANHAS.list({ prefix: 'campanha:', cursor });
    for (const key of page.keys) {
      const value = await env.CAMPANHAS.get(key.name, 'json');
      if (value) items.push({ id: key.name.slice('campanha:'.length), ...value });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return items;
}

// Carrega o índice; enquanto os registros antigos (uma chave por disparo) não tiverem sido
// incorporados, tenta migrá-los. Se a cota de list() do dia já acabou, segue com o que o índice tem.
async function loadIndex(env) {
  const idx = (await env.CAMPANHAS.get(INDEX_KEY, 'json')) || { migrated: false, items: [], deleted: [] };
  if (idx.migrated) return idx;
  try {
    const legacy = await legacyList(env);
    const byId = new Map(legacy.map(d => [d.id, d]));
    for (const item of idx.items) byId.set(item.id, item);
    for (const id of idx.deleted || []) byId.delete(id);
    const migrated = { migrated: true, items: sortByDate([...byId.values()]) };
    await env.CAMPANHAS.put(INDEX_KEY, JSON.stringify(migrated));
    return migrated;
  } catch (err) {
    return { ...idx, deleted: idx.deleted || [], pending: true };
  }
}

async function saveIndex(env, idx) {
  const { pending, ...rest } = idx;
  rest.items = sortByDate(rest.items);
  await env.CAMPANHAS.put(INDEX_KEY, JSON.stringify(rest));
}

async function findCampanha(env, idx, id) {
  const inIndex = idx.items.find(d => d.id === id);
  if (inIndex) return inIndex;
  if (idx.migrated || (idx.deleted || []).includes(id)) return null;
  const legacy = await env.CAMPANHAS.get('campanha:' + id, 'json');
  return legacy ? { id, ...legacy } : null;
}

const METRICAS = ['comprado', 'clicado', 'lido', 'recebido', 'enviado', 'falho', 'pedidos'];
function cleanMetricas(m) {
  if (!m || typeof m !== 'object') return null;
  const out = {};
  for (const k of METRICAS) if (m[k] !== '' && m[k] != null && Number.isFinite(Number(m[k]))) out[k] = Number(m[k]);
  return Object.keys(out).length ? out : null;
}

function campanhaDocFromBody(body) {
  return {
    nome: String(body.nome),
    canal: String(body.canal),
    data: String(body.data),
    vigencia: String(body.vigencia),
    estado: String(body.estado),
    cluster: String(body.cluster),
    enviados: Number(body.enviados) || 0,
    abriram: Number(body.abriram) || 0,
    vendaGerada: Number(body.vendaGerada) || 0,
    positivacao: Number(body.positivacao) || 0,
    imagemId: body.imagemId ? String(body.imagemId) : null,
    planilhaId: body.planilhaId ? String(body.planilhaId) : null,
    planilhaNome: body.planilhaId && body.planilhaNome ? String(body.planilhaNome).slice(0, 200) : null,
    planilhaLinhas: body.planilhaId ? Number(body.planilhaLinhas) || 0 : 0,
    metricas: cleanMetricas(body.metricas),
  };
}

async function dropAttachments(env, existing, doc) {
  if (existing?.imagemId && existing.imagemId !== doc?.imagemId) {
    await env.CAMPANHAS.delete('imagem:' + existing.imagemId).catch(() => {});
  }
  if (existing?.planilhaId && existing.planilhaId !== doc?.planilhaId) {
    await env.CAMPANHAS.delete('planilha:' + existing.planilhaId).catch(() => {});
  }
}

async function readBody(request) {
  try {
    const body = await request.json();
    const required = ['nome', 'canal', 'data', 'vigencia', 'estado', 'cluster'];
    for (const field of required) {
      if (!body[field]) return { error: `Campo obrigatório ausente: ${field}` };
    }
    return { body };
  } catch {
    return { error: 'JSON inválido' };
  }
}

async function handleCampanhas(request, env, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api','campanhas', maybe id]
  const id = parts[2];

  if (request.method === 'GET' && !id) {
    const idx = await loadIndex(env);
    return json(sortByDate([...idx.items]), 200, idx.pending ? { 'x-radar-migration': 'pending' } : {});
  }

  if (request.method === 'POST' && !id) {
    const { body, error } = await readBody(request);
    if (error) return json({ error }, 400);
    const idx = await loadIndex(env);
    const doc = { id: crypto.randomUUID(), ...campanhaDocFromBody(body), criadoEm: new Date().toISOString() };
    idx.items.push(doc);
    await saveIndex(env, idx);
    return json(doc, 201);
  }

  if (request.method === 'PUT' && id) {
    const { body, error } = await readBody(request);
    if (error) return json({ error }, 400);
    const idx = await loadIndex(env);
    const existing = await findCampanha(env, idx, id);
    if (!existing) return json({ error: 'Disparo não encontrado' }, 404);
    const doc = {
      id,
      ...campanhaDocFromBody(body),
      criadoEm: existing.criadoEm,
      atualizadoEm: new Date().toISOString(),
    };
    await dropAttachments(env, existing, doc);
    idx.items = idx.items.filter(d => d.id !== id);
    idx.items.push(doc);
    await saveIndex(env, idx);
    return json(doc);
  }

  if (request.method === 'DELETE' && id) {
    const idx = await loadIndex(env);
    const existing = await findCampanha(env, idx, id);
    await dropAttachments(env, existing, null);
    idx.items = idx.items.filter(d => d.id !== id);
    if (!idx.migrated) idx.deleted = [...new Set([...(idx.deleted || []), id])];
    await saveIndex(env, idx);
    await env.CAMPANHAS.delete('campanha:' + id).catch(() => {});
    return json({ ok: true });
  }

  return json({ error: 'Não encontrado' }, 404);
}

async function handleImagens(request, env, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api','imagens', maybe id]
  const id = parts[2];

  if (request.method === 'POST' && !id) {
    const contentType = request.headers.get('content-type') || '';
    if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
      return json({ error: 'Tipo de imagem não suportado. Use PNG, JPEG, WEBP ou GIF.' }, 400);
    }
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength === 0) return json({ error: 'Arquivo vazio' }, 400);
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      return json({ error: 'Imagem maior que 8 MB' }, 413);
    }
    const newId = crypto.randomUUID();
    await env.CAMPANHAS.put('imagem:' + newId, bytes, { metadata: { contentType } });
    return json({ id: newId }, 201);
  }

  if (request.method === 'GET' && id) {
    const { value, metadata } = await env.CAMPANHAS.getWithMetadata('imagem:' + id, 'arrayBuffer');
    if (!value) return new Response('Não encontrado', { status: 404 });
    return new Response(value, {
      headers: {
        'content-type': metadata?.contentType || 'application/octet-stream',
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });
  }

  return json({ error: 'Não encontrado' }, 404);
}

const MAX_PLANILHA_BYTES = 10 * 1024 * 1024;

// A planilha chega já convertida no navegador: { headers: [...], rows: [[...], ...] }.
async function handlePlanilhas(request, env, url) {
  const id = url.pathname.split('/').filter(Boolean)[2];

  if (request.method === 'POST' && !id) {
    const text = await request.text();
    if (text.length > MAX_PLANILHA_BYTES) return json({ error: 'Planilha grande demais (máx. 10 MB).' }, 413);
    let data;
    try { data = JSON.parse(text); } catch { return json({ error: 'Planilha inválida.' }, 400); }
    if (!Array.isArray(data.headers) || !Array.isArray(data.rows)) return json({ error: 'Planilha inválida.' }, 400);
    const clean = {
      headers: data.headers.map(h => String(h ?? '')),
      rows: data.rows.filter(Array.isArray).map(r => r.map(c => (c == null ? '' : String(c)))),
    };
    const newId = crypto.randomUUID();
    await env.CAMPANHAS.put('planilha:' + newId, JSON.stringify(clean));
    return json({ id: newId, linhas: clean.rows.length }, 201);
  }

  if (request.method === 'GET' && id) {
    const value = await env.CAMPANHAS.get('planilha:' + id);
    if (!value) return json({ error: 'Planilha não encontrada' }, 404);
    return new Response(value, {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' },
    });
  }

  return json({ error: 'Não encontrado' }, 404);
}

/* ------------------------------------------------------------------ v2 (2026-12-08)
   Campanha -> disparos. A Manu monta as campanhas (v2:config); a VM le o Krolik e o BI e grava
   os numeros (v2:dados) e a planilha de quem comprou (v2:compradores:<id>), a cada 15 minutos.
   Enquanto a VM nao recalcula uma campanha alterada, os numeros sao a soma da previa dos disparos. */

const V2_CONFIG = 'v2:config';
const V2_DADOS = 'v2:dados';
const ISO = /^\d{4}-\d{2}-\d{2}$/;

const assinatura = c => [[...(c.disparos || [])].sort().join(','), c.inicio || '', c.fim || ''].join('|');
const somar = (alvo, origem) => { for (const [k, v] of Object.entries(origem || {})) alvo[k] = (alvo[k] || 0) + (Number(v) || 0); return alvo; };
const ordenarPorValor = obj => Object.entries(obj || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([k]) => k);
// lamina de campanha do historico tambem e a do registro antigo (index:campanhas): nunca apagar
const doHistorico = c => String(c.origem || '').startsWith('historico');
// nomes parecidos (o Krolik as vezes muda a grafia: VITRINE ON x VITRINI ON): coeficiente de Dice por pares de letras
const parecido = (a, b) => {
  if (a === b) return 1;
  const pares = s => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const p = s.slice(i, i + 2); m.set(p, (m.get(p) || 0) + 1); } return m; };
  const pa = pares(a), pb = pares(b);
  let comum = 0, na = 0, nb = 0;
  for (const v of pa.values()) na += v;
  for (const v of pb.values()) nb += v;
  for (const [p, v] of pa) comum += Math.min(v, pb.get(p) || 0);
  return na + nb ? (2 * comum) / (na + nb) : 0;
};
const baseDe = chave => String(chave).split('|').slice(1).join('|');

async function lerConfig(env) {
  return (await env.CAMPANHAS.get(V2_CONFIG, 'json')) || { versao: 1, campanhas: [], ignorados: [], manuais: {} };
}

function montarV2(config, dados) {
  const D = dados || { disparos: {}, campanhas: {} };
  const manuais = config.manuais || {};
  const usados = new Set();
  const campanhas = (config.campanhas || []).map(c => {
    const calc = D.campanhas && D.campanhas[c.id];
    const atual = Boolean(calc && calc.assinatura === assinatura(c));
    const disparos = (c.disparos || []).map(k => {
      usados.add(k);
      if (manuais[k]) {
        const m = manuais[k];
        return { chave: k, manual: true, nome: m.nome, data: m.data, enviados: m.enviados, abriram: m.abriram,
          positivacao: m.positivacao, venda: m.venda, ufs: {}, status: {} };
      }
      const r = D.disparos && D.disparos[k];
      if (!r) return { chave: k, nome: baseDe(k), data: String(k).slice(0, 10), enviados: 0, status: {}, ufs: {}, semDados: true };
      const p = atual ? (calc.porDisparo || {})[k] : r.previa;
      return { chave: k, nome: r.nome, data: r.data, hora: r.hora, agendamentos: r.agendamentos, enviados: r.enviados,
        status: r.status, ufs: r.ufs, positivacao: p ? p.positivacao : null, venda: p ? p.venda : null, pedidos: p ? p.pedidos : null };
    }).sort((a, b) => (a.data + (a.hora || '')).localeCompare(b.data + (b.hora || '')));

    let t;
    if (atual) {
      t = { enviados: calc.enviados, abriram: calc.abriram, status: calc.status, ufs: calc.ufs, clusters: calc.clusters,
        venda: calc.totais.venda, positivacao: calc.totais.positivacao, pedidos: calc.totais.pedidos, clientes: calc.clientes,
        vendaUfs: calc.vendaUfs, vendaClusters: calc.vendaClusters };
    } else {
      t = { enviados: 0, abriram: 0, status: {}, ufs: {}, clusters: {}, venda: 0, positivacao: 0, pedidos: 0, clientes: null };
      for (const d of disparos) {
        t.enviados += Number(d.enviados) || 0;
        t.abriram += d.manual ? (Number(d.abriram) || 0) : (Number(d.status.lido) || 0) + (Number(d.status.respondeu) || 0);
        somar(t.status, d.status); somar(t.ufs, d.ufs);
        const r = !d.manual && D.disparos[d.chave];
        if (r) somar(t.clusters, r.clusters);
        t.venda += Number(d.venda) || 0; t.positivacao += Number(d.positivacao) || 0; t.pedidos += Number(d.pedidos) || 0;
      }
    }
    const ufs = ordenarPorValor(t.ufs);
    return {
      id: c.id, nome: c.nome, canal: 'Web', data: c.inicio, inicio: c.inicio, vigencia: c.fim,
      estado: ufs.join(' / ') || '—', cluster: ordenarPorValor(t.clusters).filter(k => k !== 'Não identificado').join(', '),
      enviados: t.enviados, abriram: t.abriram, vendaGerada: Math.round(t.venda * 100) / 100, positivacao: t.positivacao,
      pedidos: t.pedidos, clientes: t.clientes, status: t.status, ufs: t.ufs, clusters: t.clusters,
      vendaUfs: t.vendaUfs || null, vendaClusters: t.vendaClusters || null, disparos,
      imagemId: c.imagemId || null,
      planilhaId: atual && calc.compradores ? 'comp:' + c.id : null, planilhaNome: 'Clientes que compraram',
      planilhaLinhas: atual ? calc.compradores : 0, calculando: !atual, origem: c.origem || 'manu',
      criadoEm: c.criadoEm, atualizadoEm: c.atualizadoEm,
    };
  });

  const ignorados = new Set(config.ignorados || []);
  const sugerir = r => {
    const base = baseDe(r.chave);
    let melhor = null;
    for (const c of config.campanhas || []) {
      const mesmoNome = (c.disparos || []).some(k => parecido(baseDe(k), base) >= 0.75);
      const dentro = c.inicio <= r.data && r.data <= c.fim;
      const perto = mesmoNome && (Date.parse(r.data) - Date.parse(c.fim)) / 864e5 <= 10 && r.data >= c.inicio;
      if ((dentro || perto) && (!melhor || c.inicio > melhor.inicio)) melhor = c;
    }
    return melhor ? { id: melhor.id, nome: melhor.nome } : null;
  };
  const pendentes = [], ignoradosLista = [];
  for (const [k, r] of Object.entries(D.disparos || {})) {
    if (usados.has(k)) continue;
    const item = { chave: k, nome: r.nome, data: r.data, hora: r.hora, agendamentos: r.agendamentos, enviados: r.enviados,
      status: r.status, ufs: r.ufs, previa: r.previa || null };
    if (ignorados.has(k)) ignoradosLista.push(item);
    else pendentes.push({ ...item, sugestao: sugerir(r) });
  }
  const porData = (a, b) => (b.data + (b.hora || '')).localeCompare(a.data + (a.hora || ''));
  return { campanhas: campanhas.sort((a, b) => (b.inicio || '').localeCompare(a.inicio || '')),
    pendentes: pendentes.sort(porData), ignorados: ignoradosLista.sort(porData),
    vendaAte: D.vendaAte || null, geradoEm: D.geradoEm || null, custoPorEnvio: 0.04 };
}

function campanhaDoCorpo(body, dados, manuais) {
  const nome = String(body.nome || '').trim().slice(0, 120);
  let inicio = String(body.inicio || ''), fim = String(body.fim || '');
  if (!nome) return { error: 'Dê um nome para a campanha.' };
  if (!ISO.test(inicio) || !ISO.test(fim)) return { error: 'Informe o início e o fim da vigência.' };
  if (fim < inicio) return { error: 'O fim da vigência não pode ser antes do início.' };
  const disparos = [...new Set((Array.isArray(body.disparos) ? body.disparos : []).map(String))].slice(0, 200);
  // a vigencia sempre cobre os dias dos disparos ligados
  for (const k of disparos) {
    const d = (dados && dados.disparos && dados.disparos[k] && dados.disparos[k].data) || (manuais[k] && manuais[k].data);
    if (d && d < inicio) inicio = d;
    if (d && d > fim) fim = d;
  }
  return { campanha: { nome, inicio, fim, disparos, imagemId: body.imagemId ? String(body.imagemId) : null } };
}

// 11/12/2026 (pedido do Eduardo): codigos dos produtos da promocao, por estado do cliente ('*' = todos os estados).
// Vem por PUT /api/v2/campanhas/<id> com acao: 'produtos' (o proxy do Superset so repassa api/campanhas/<id>).
function limparProdutos(entrada) {
  const out = {};
  if (!entrada || typeof entrada !== 'object') return out;
  for (const [k0, lista] of Object.entries(entrada)) {
    const k = String(k0).trim().toUpperCase();
    if (k !== '*' && !/^[A-Z]{2}$/.test(k)) continue;
    const cods = [...new Set((Array.isArray(lista) ? lista : String(lista || '').split(/[^0-9]+/)).map(x => String(x).trim()).filter(x => /^[0-9]{1,8}$/.test(x)))].slice(0, 600);
    if (cods.length) out[k] = cods;
  }
  return out;
}

async function handleV2(request, env, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api','v2', recurso, id]
  let recurso = parts[2] || '';
  const id = parts[3];

  if (request.method === 'GET' && !recurso) {
    const [config, dados] = await Promise.all([lerConfig(env), env.CAMPANHAS.get(V2_DADOS, 'json')]);
    return json(montarV2(config, dados));
  }

  let body = {};
  if (request.method !== 'DELETE') {
    try { body = await request.json(); } catch { return json({ error: 'JSON inválido' }, 400); }
  }
  // 09/12/2026: o proxy do Superset so repassa api/campanhas; o "nao e promocao" chega por la com acao: 'ignorar'
  if (recurso === 'campanhas' && request.method === 'POST' && !id && body && body.acao === 'ignorar') recurso = 'ignorar';
  const config = await lerConfig(env);
  config.campanhas = config.campanhas || [];
  config.ignorados = config.ignorados || [];
  const agora = new Date().toISOString();
  const tirarDosOutros = (chaves, menosId) => {
    const s = new Set(chaves);
    for (const c of config.campanhas) if (c.id !== menosId) c.disparos = (c.disparos || []).filter(k => !s.has(k));
    config.ignorados = config.ignorados.filter(k => !s.has(k));
  };
  const salvar = async () => { config.atualizadoEm = agora; await env.CAMPANHAS.put(V2_CONFIG, JSON.stringify(config)); };

  if (recurso === 'campanhas' && request.method === 'PUT' && id && body && body.acao === 'produtos') {
    const atual = config.campanhas.find(c => c.id === id);
    if (!atual) return json({ error: 'Campanha n\u00e3o encontrada' }, 404);
    atual.produtos = limparProdutos(body.produtos);
    atual.atualizadoEm = agora;
    await salvar();
    return json({ id, produtos: atual.produtos });
  }
  if (recurso === 'campanhas' && (request.method === 'POST' || request.method === 'PUT')) {
    const dados = await env.CAMPANHAS.get(V2_DADOS, 'json');
    const { campanha, error } = campanhaDoCorpo(body, dados, config.manuais || {});
    if (error) return json({ error }, 400);
    if (request.method === 'POST' && !id) {
      const nova = { id: crypto.randomUUID(), ...campanha, origem: 'manu', criadoEm: agora, atualizadoEm: agora };
      tirarDosOutros(nova.disparos, nova.id);
      config.campanhas.push(nova);
      await salvar();
      return json({ id: nova.id }, 201);
    }
    const atual = config.campanhas.find(c => c.id === id);
    if (!atual) return json({ error: 'Campanha não encontrada' }, 404);
    if (atual.imagemId && atual.imagemId !== campanha.imagemId && !doHistorico(atual)) await env.CAMPANHAS.delete('imagem:' + atual.imagemId).catch(() => {});
    Object.assign(atual, campanha, { atualizadoEm: agora });
    tirarDosOutros(atual.disparos, atual.id);
    await salvar();
    return json({ id });
  }

  if (recurso === 'campanhas' && request.method === 'DELETE' && id) {
    const atual = config.campanhas.find(c => c.id === id);
    if (!atual) return json({ ok: true });
    if (atual.imagemId && !doHistorico(atual)) await env.CAMPANHAS.delete('imagem:' + atual.imagemId).catch(() => {});
    config.campanhas = config.campanhas.filter(c => c.id !== id);
    await salvar();
    await env.CAMPANHAS.delete('v2:compradores:' + id).catch(() => {});
    return json({ ok: true });
  }

  if (recurso === 'ignorar' && request.method === 'POST') {
    const chaves = (Array.isArray(body.chaves) ? body.chaves : []).map(String);
    if (!chaves.length) return json({ error: 'Nenhum disparo informado' }, 400);
    const s = new Set(config.ignorados);
    if (body.ignorar === false) chaves.forEach(k => s.delete(k));
    else { tirarDosOutros(chaves, null); chaves.forEach(k => s.add(k)); }
    config.ignorados = [...s];
    await salvar();
    return json({ ok: true });
  }

  return json({ error: 'Não encontrado' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/api/v2')) {
        return await handleV2(request, env, url);
      }
      const caminho = decodeURIComponent(url.pathname);
      if (caminho.startsWith('/api/planilhas/comp:')) {
        const cid = caminho.slice('/api/planilhas/comp:'.length);
        const value = await env.CAMPANHAS.get('v2:compradores:' + cid);
        if (!value) return json({ error: 'Planilha não encontrada' }, 404);
        return new Response(value, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
      }
      if (url.pathname.startsWith('/api/planilhas')) {
        return await handlePlanilhas(request, env, url);
      }
      if (url.pathname.startsWith('/api/campanhas')) {
        return await handleCampanhas(request, env, url);
      }
      if (url.pathname.startsWith('/api/imagens')) {
        return await handleImagens(request, env, url);
      }
    } catch (err) {
      const quota = /limit exceeded/i.test(String(err && err.message));
      return json(
        { error: quota ? 'Limite diário do banco de dados atingido. Tente novamente mais tarde.' : 'Erro interno ao acessar os dados.' },
        quota ? 503 : 500,
      );
    }
    return env.ASSETS.fetch(request);
  },
};

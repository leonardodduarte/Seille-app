// Camada de dados do app Seille: login, banco, arquivos e leitura com IA via Supabase.
// Expõe a mesma interface que o app usava no claude.ai: window.claude.use("db" | "assets" | "sample" | "downloads").
(() => {
  const CFG = window.SEILLE_CONFIG || {};
  const configurado = CFG.supabaseUrl && CFG.supabaseAnonKey && !/COLE_AQUI/.test(CFG.supabaseUrl + CFG.supabaseAnonKey);
  const sb = configurado ? window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey) : null;
  window.seilleAuth = { email: "", perfil: "completo", sair: async () => { if (sb) await sb.auth.signOut(); location.reload(); } };

  let pronto; const prontoP = new Promise(r => { pronto = r; });
  const store = {};          // col -> Map(id -> data)
  const ouvintes = {};       // col -> Set(fn)
  const ouvDoc = {};         // "col/id" -> Set(fn)
  const mapa = c => (store[c] ||= new Map());

  const snapCol = c => {
    const docs = [...mapa(c).entries()].map(([id, data]) => ({ id, exists: true, data: () => data, metadata: { fromCache: false, hasPendingWrites: false } }));
    return { docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: { fromCache: false, hasPendingWrites: false } };
  };
  const snapDoc = (c, id) => { const d = mapa(c).get(id); return { id, exists: !!d, data: () => d, metadata: { fromCache: false, hasPendingWrites: false } }; };
  const pendentes = {};
  const avisaDepois = c => { if (pendentes[c]) return; pendentes[c] = setTimeout(() => { delete pendentes[c]; avisa(c); }, 1500); };
  const avisa = c => {
    const s = snapCol(c); (ouvintes[c] || []).forEach(fn => { try { fn(s); } catch (e) { console.error(e); } });
    for (const k of Object.keys(ouvDoc)) if (k.startsWith(c + "/")) { const id = k.slice(c.length + 1); ouvDoc[k].forEach(fn => fn(snapDoc(c, id))); }
  };
  const erro = e => { console.error(e); const m = String(e?.message || e || ""); return { code: /row-level|permission|policy|JWT/i.test(m) ? "invalid_argument" : "unavailable", message: m }; };

  async function grava(c, id, data) {
    const { error } = await sb.from("docs").upsert({ col: c, id, data, updated_at: new Date().toISOString() });
    if (error) throw erro(error);
    mapa(c).set(id, data); avisa(c);
  }
  async function apaga(c, id) {
    const { error } = await sb.from("docs").delete().eq("col", c).eq("id", id);
    if (error) throw erro(error);
    mapa(c).delete(id); avisa(c);
  }
  const novoId = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()).replace(/-/g, "").slice(0, 20);

  function docRef(c, id) {
    return {
      id, path: c + "/" + id,
      get: async () => { await prontoP; return snapDoc(c, id); },
      set: data => grava(c, id, JSON.parse(JSON.stringify(data))),
      update: data => grava(c, id, { ...(mapa(c).get(id) || {}), ...JSON.parse(JSON.stringify(data)) }),
      delete: () => apaga(c, id),
      onSnapshot(next) {
        const k = c + "/" + id; (ouvDoc[k] ||= new Set()).add(next);
        prontoP.then(() => next(snapDoc(c, id)));
        return () => ouvDoc[k].delete(next);
      },
    };
  }
  const db = {
    collection(c) {
      return {
        path: c,
        doc: id => docRef(c, id || novoId()),
        add: async data => { const id = novoId(); await grava(c, id, JSON.parse(JSON.stringify(data))); return docRef(c, id); },
        get: async () => { await prontoP; return snapCol(c); },
        onSnapshot(next) { (ouvintes[c] ||= new Set()).add(next); prontoP.then(() => next(snapCol(c))); return () => ouvintes[c].delete(next); },
      };
    },
    doc(path) { const [c, id] = path.split("/"); return docRef(c, id); },
  };

  const assets = {
    async upload(file) {
      const nome = (file.name || "arquivo").normalize("NFD").replace(/[^\w.-]+/g, "_").slice(-60);
      const path = novoId() + "-" + nome;
      const { error } = await sb.storage.from("comprovantes").upload(path, file, { contentType: file.type || "application/octet-stream" });
      if (error) throw erro(error);
      return { id: path, url: null, sizeBytes: file.size, contentType: file.type };
    },
    async delete(id) { await sb.storage.from("comprovantes").remove([id]); },
    async baixar(id) { const { data, error } = await sb.storage.from("comprovantes").download(id); if (error) throw erro(error); return data; },
  };
  // Abre um comprovante guardado (links com data-blob)
  document.addEventListener("click", async e => {
    const a = e.target.closest?.("[data-blob]"); if (!a || !sb) return;
    e.preventDefault(); e.stopPropagation();
    const w = window.open("", "_blank");
    const { data, error } = await sb.storage.from("comprovantes").createSignedUrl(a.dataset.blob, 600);
    if (error || !data) { if (w) w.close(); alert("Não foi possível abrir o arquivo."); return; }
    if (w) w.location = data.signedUrl; else location.href = data.signedUrl;
  }, true);

  const b64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.onerror = rej; r.readAsDataURL(blob); });
  const sample = Object.assign(async () => { throw { code: "unavailable" }; }, {
    limits: async () => ({ images: { maxCount: 3, mediaTypes: ["image/jpeg", "image/png", "image/webp"] } }),
    async json(prompt, opts = {}) {
      const images = [];
      for (const im of [].concat(opts.images || [])) images.push({ media_type: im.type || "image/jpeg", data: await b64(im) });
      const { data, error } = await sb.functions.invoke("ler-comprovante", { body: { prompt, images } });
      if (error) { let code = "unavailable"; try { const j = await error.context.json(); code = j.code || code; } catch {} throw { code, message: String(error.message || error) }; }
      return data;
    },
  });
  const downloads = {
    async save({ filename, data }) {
      const url = URL.createObjectURL(new Blob([data], { type: /\.csv$/i.test(filename) ? "text/csv" : "application/octet-stream" }));
      const a = document.createElement("a"); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    },
  };

  // Ligação com a Nuvemshop (função "nuvemshop" no Supabase)
  window.seilleNuvem = {
    async chamar(acao, extra = {}) {
      if (!sb) throw { code: "unavailable" };
      const { data, error } = await sb.functions.invoke("nuvemshop", { body: { acao, ...extra } });
      if (error) { let j = {}; try { j = await error.context.json(); } catch {} throw { code: j.code || (error.context?.status === 404 ? "sem_funcao" : "unavailable"), motivo: j.motivo, status: error.context?.status, message: j.message || String(error.message || error) }; }
      return data;
    },
  };

  // Chamada genérica às funções do Supabase (ex.: "planilha")
  window.seilleFuncao = async (nome, acao, extra = {}) => {
    if (!sb) throw { code: "unavailable" };
    const { data, error } = await sb.functions.invoke(nome, { body: { acao, ...extra } });
    if (error) { let j = {}; try { j = await error.context.json(); } catch {} const semResposta = !error.context || error.name === "FunctionsFetchError"; throw { ...j, code: j.code || (semResposta ? "sem_conexao" : error.context?.status === 404 ? "sem_funcao" : "unavailable"), status: error.context?.status, message: j.erro || j.message || String(error.message || error) }; }
    return data;
  };

  const CAPS = { db, assets, sample, downloads };
  window.claude = { use: async nome => { if (!sb) return null; await prontoP; return CAPS[nome] ?? null; } };

  // ---------- carga inicial + tempo real ----------
  async function carregar() {
    for (let de = 0; ; de += 1000) {
      const { data, error } = await sb.from("docs").select("col,id,data").range(de, de + 999);
      if (error) throw error;
      data.forEach(r => mapa(r.col).set(r.id, r.data));
      if (data.length < 1000) break;
    }
    sb.channel("docs").on("postgres_changes", { event: "*", schema: "public", table: "docs" }, p => {
      if (p.eventType === "DELETE") { const o = p.old || {}; if (o.col && o.id) { mapa(o.col).delete(o.id); avisaDepois(o.col); } }
      else { const n = p.new; mapa(n.col).set(n.id, n.data); avisaDepois(n.col); }
    }).subscribe();
    pronto();
  }

  // ---------- tela de login ----------
  const urlApp = () => location.origin + location.pathname;
  // Traduz o erro do Supabase para o que a pessoa precisa fazer
  function motivo(error) {
    const m = String(error?.message || error || ""), st = error?.status;
    if (/invalid login credentials/i.test(m)) return "E-mail ou senha incorretos. Confira os dois ou use “Esqueci minha senha”.";
    if (/email not confirmed/i.test(m)) return "Este e-mail ainda não foi confirmado. Abra o e-mail de confirmação do Supabase ou peça para marcar o usuário como confirmado.";
    if (/rate limit|too many/i.test(m) || st === 429) return "Muitas tentativas seguidas. Espere alguns minutos e tente de novo.";
    if (/password.*(at least|should)/i.test(m)) return "A senha precisa ter pelo menos 6 caracteres.";
    if (/fetch|network|load failed|timeout/i.test(m) || !st || st >= 500)
      return "Não foi possível falar com o servidor do app. Verifique a internet. Se a internet estiver normal, o banco de dados no Supabase pode estar pausado: entre em supabase.com, abra o projeto e clique em “Restore project”.";
    return "Não foi possível entrar (" + m + ").";
  }
  const lerr = txt => { const er = document.getElementById("lerr"); if (er) { er.hidden = !txt; er.textContent = txt || ""; } };
  const lok = txt => { const ok = document.getElementById("lok"); if (ok) { ok.hidden = !txt; ok.textContent = txt || ""; } };
  function telaLogin(msg) {
    const el = document.getElementById("login");
    el.hidden = false;
    el.innerHTML = `<form class="modal" id="lf" style="max-width:380px">
      <img src="icons/icon-192.png?v=2" alt="Seille" class="llogo">
      ${configurado ? `<p class="sub" style="margin:0">Entre com o e-mail e a senha cadastrados.</p>
      <div class="f"><label for="le">E-mail</label><input id="le" type="email" autocomplete="username" required></div>
      <div class="f"><label for="ls">Senha</label><input id="ls" type="password" autocomplete="current-password" required></div>
      <div class="err" id="lerr" ${msg ? "" : "hidden"}>${msg || ""}</div>
      <div class="sub" id="lok" hidden></div>
      <button class="btn pri" type="submit">Entrar</button>
      <button class="btn" type="button" id="lesq">Esqueci minha senha</button>`
      : `<div class="banner warn">O app ainda não foi conectado ao banco de dados. Preencha o arquivo config.js com o endereço e a chave pública do Supabase (veja o LEIAME).</div>`}
    </form>`;
    const f = document.getElementById("lf");
    if (!configurado) return;
    f.addEventListener("submit", async e => {
      e.preventDefault();
      const btn = f.querySelector("button[type=submit]"); btn.disabled = true; btn.textContent = "Entrando…"; lerr(""); lok("");
      let error;
      try { ({ error } = await sb.auth.signInWithPassword({ email: f.le.value.trim(), password: f.ls.value })); } catch (x) { error = x; }
      if (error) { lerr(motivo(error)); btn.disabled = false; btn.textContent = "Entrar"; return; }
      location.reload();
    });
    document.getElementById("lesq").addEventListener("click", async () => {
      const email = f.le.value.trim(); lerr(""); lok("");
      if (!email) { lerr("Digite seu e-mail acima e toque de novo em “Esqueci minha senha”."); f.le.focus(); return; }
      const b = document.getElementById("lesq"); b.disabled = true; b.textContent = "Enviando…";
      let error;
      try { ({ error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: urlApp() })); } catch (x) { error = x; }
      b.disabled = false; b.textContent = "Esqueci minha senha";
      if (error) { lerr(motivo(error)); return; }
      lok("Se este e-mail estiver cadastrado, chega em alguns minutos um link para criar uma senha nova. Confira também a caixa de spam. Abra o link neste mesmo aparelho.");
    });
  }
  // Tela para criar a senha nova, depois de abrir o link do e-mail
  function telaNovaSenha() {
    const el = document.getElementById("login");
    el.hidden = false;
    el.innerHTML = `<form class="modal" id="nf" style="max-width:380px">
      <img src="icons/icon-192.png?v=2" alt="Seille" class="llogo">
      <p class="sub" style="margin:0">Crie a sua senha nova.</p>
      <div class="f"><label for="ns1">Senha nova</label><input id="ns1" type="password" autocomplete="new-password" minlength="6" required></div>
      <div class="f"><label for="ns2">Repita a senha nova</label><input id="ns2" type="password" autocomplete="new-password" minlength="6" required></div>
      <div class="err" id="lerr" hidden></div>
      <button class="btn pri" type="submit">Salvar senha e entrar</button>
    </form>`;
    const f = document.getElementById("nf");
    f.addEventListener("submit", async e => {
      e.preventDefault(); lerr("");
      if (f.ns1.value.length < 6) { lerr("A senha precisa ter pelo menos 6 caracteres."); return; }
      if (f.ns1.value !== f.ns2.value) { lerr("As duas senhas estão diferentes."); return; }
      const btn = f.querySelector("button"); btn.disabled = true; btn.textContent = "Salvando…";
      let error;
      try { ({ error } = await sb.auth.updateUser({ password: f.ns1.value })); } catch (x) { error = x; }
      if (error) { lerr(motivo(error)); btn.disabled = false; btn.textContent = "Salvar senha e entrar"; return; }
      location.replace(urlApp());
    });
  }

  (async () => {
    if (document.readyState === "loading") await new Promise(r => document.addEventListener("DOMContentLoaded", r));
    if (!sb) { telaLogin(); return; }
    // Link de "Esqueci minha senha": o Supabase volta com type=recovery no endereço
    const voltaDeRecuperacao = /type=recovery/.test(location.hash + location.search);
    const erroNoLink = /error_description=([^&]+)/.exec(location.hash + location.search);
    if (erroNoLink) { history.replaceState(null, "", urlApp()); telaLogin("O link para criar senha nova expirou ou já foi usado. Peça outro em “Esqueci minha senha”."); return; }
    let session = null;
    try { ({ data: { session } } = await sb.auth.getSession()); }
    catch (e) { telaLogin(motivo(e)); return; }
    if (voltaDeRecuperacao && session) { telaNovaSenha(); return; }
    if (!session) { telaLogin(); return; }
    window.seilleAuth.email = session.user.email;
    // perfil de acesso: "completo" (padrão) ou "pedidos" (só Painel e Pedidos)
    try { const { data: m } = await sb.from("membros").select("*").ilike("email", session.user.email).maybeSingle(); window.seilleAuth.perfil = m?.perfil || "completo"; }
    catch (_) { window.seilleAuth.perfil = "completo"; }
    try { await carregar(); }
    catch (e) {
      console.error(e);
      const semConexao = /fetch|network|load failed|timeout/i.test(String(e?.message || e)) || !e?.code;
      if (semConexao) { telaLogin(motivo(e)); return; }
      telaLogin("Sua conta não tem acesso aos dados da Seille. Peça para incluir seu e-mail na lista de membros."); await sb.auth.signOut();
    }
  })();

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
})();

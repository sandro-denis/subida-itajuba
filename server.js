// Servidor do Desafio Itajubá Tech — sem dependências (só Node.js)
// Rode com:  node server.js   e abra o endereço que aparecer no terminal.
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const DIR = __dirname;
const lerJSON = (f, padrao) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8")); } catch { return padrao; } };
const salvarJSON = (f, d) => fs.writeFileSync(path.join(DIR, f), JSON.stringify(d, null, 2));

const config = lerJSON("config.json", { porta: 3000, tempoPorPergunta: 20, perguntasPorJogo: 20, senhaAdmin: "senac" });
// Na nuvem a porta e a senha vêm de variáveis de ambiente
if (process.env.PORT) config.porta = Number(process.env.PORT);
if (process.env.SENHA_ADMIN) config.senhaAdmin = process.env.SENHA_ADMIN;
let banco = lerJSON("questoes.json", []);
let ranking = lerJSON("ranking.json", []); // melhor resultado de cada jogador
const jogos = new Map();                   // partidas em andamento
const telas = new Set();                   // conexões SSE (telão e celulares)

// ---------- utilidades ----------
const embaralhar = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const chave = (nome, curso) => (nome.trim().toLowerCase() + "|" + curso.trim().toLowerCase());
const ordenar = () => ranking.sort((a, b) => b.pontos - a.pontos || b.acertos - a.acertos || a.quando - b.quando);

function estado() {
  ordenar();
  const jogando = [...jogos.values()].filter(j => !j.fim).map(j => ({ nome: j.nome, curso: j.curso, pontos: j.pontos, i: j.i, total: j.perguntas.length }));
  return { ranking: ranking.slice(0, 50), jogando, totalJogadores: ranking.length };
}
function transmitir() {
  const msg = `data: ${JSON.stringify(estado())}\n\n`;
  for (const res of telas) res.write(msg);
}
let agendado = null; // agrupa vários eventos seguidos num só envio
const avisar = () => { if (!agendado) agendado = setTimeout(() => { agendado = null; transmitir(); }, 150); };

// Estilo Kahoot: certo vale de 1000 (na hora) até 500 (no fim do tempo)
function calcularPontos(segundos, tempo) {
  if (segundos > tempo + 1) return 0;
  return Math.round(1000 * (1 - Math.min(segundos, tempo) / tempo / 2));
}

function corpo(req) {
  return new Promise(ok => { let d = ""; req.on("data", c => { d += c; if (d.length > 1e5) req.destroy(); }); req.on("end", () => { try { ok(JSON.parse(d || "{}")); } catch { ok({}); } }); });
}
const json = (res, status, dados) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(dados)); };

function enderecoRede() {
  for (const lista of Object.values(os.networkInterfaces()))
    for (const n of lista || []) if (n.family === "IPv4" && !n.internal) return n.address;
  return "localhost";
}

// Endereço que vai no QR Code: o domínio público quando estiver online, o IP do Wi-Fi quando local
function urlPublica(req) {
  const host = req.headers["x-forwarded-host"] || req.headers.host || "";
  if (host && !/^(localhost|127\.0\.0\.1)(:|$)/.test(host)) return `${req.headers["x-forwarded-proto"] || "http"}://${host}`;
  return `http://${enderecoRede()}:${config.porta}`;
}

// ---------- rotas ----------
const rotas = {
  "GET /api/info": (req, res) => json(res, 200, { url: urlPublica(req), tempo: config.tempoPorPergunta, total: Math.min(config.perguntasPorJogo, banco.length), banco: banco.length }),

  "GET /api/eventos": (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`data: ${JSON.stringify(estado())}\n\n`);
    telas.add(res);
    req.on("close", () => telas.delete(res));
  },

  "POST /api/entrar": async (req, res) => {
    const { nome = "", curso = "" } = await corpo(req);
    if (!nome.trim() || !curso.trim()) return json(res, 400, { erro: "Informe nome e curso." });
    const id = crypto.randomUUID();
    const perguntas = embaralhar(banco.map((_, i) => i)).slice(0, config.perguntasPorJogo);
    jogos.set(id, { id, nome: nome.trim().slice(0, 30), curso: curso.trim().slice(0, 50), perguntas, i: 0, pontos: 0, acertos: 0, inicio: null, ordem: null, fim: false });
    avisar();
    json(res, 200, { id, total: perguntas.length, tempo: config.tempoPorPergunta });
  },

  "POST /api/pergunta": async (req, res) => {
    const j = jogos.get((await corpo(req)).id);
    if (!j || j.fim) return json(res, 404, { erro: "Partida não encontrada." });
    const q = banco[j.perguntas[j.i]];
    if (!j.inicio) { j.inicio = Date.now(); j.ordem = embaralhar([0, 1, 2, 3].slice(0, q.opcoes.length)); }
    json(res, 200, {
      numero: j.i + 1, total: j.perguntas.length, tema: q.tema, pergunta: q.pergunta,
      opcoes: j.ordem.map(k => q.opcoes[k]), tempo: config.tempoPorPergunta,
      restante: Math.max(0, config.tempoPorPergunta - (Date.now() - j.inicio) / 1000), pontos: j.pontos,
    });
  },

  "POST /api/responder": async (req, res) => {
    const { id, resposta } = await corpo(req);
    const j = jogos.get(id);
    if (!j || j.fim || !j.inicio) return json(res, 400, { erro: "Nada para responder." });
    const q = banco[j.perguntas[j.i]];
    const segundos = (Date.now() - j.inicio) / 1000;          // tempo medido no servidor
    const escolhida = Number.isInteger(resposta) && resposta >= 0 ? j.ordem[resposta] : -1;
    const correta = escolhida === q.correta;
    const ganho = correta ? calcularPontos(segundos, config.tempoPorPergunta) : 0;
    const certaNaTela = j.ordem.indexOf(q.correta);
    j.pontos += ganho; if (correta) j.acertos++;
    j.i++; j.inicio = null;

    let fimInfo = null;
    if (j.i >= j.perguntas.length) {
      j.fim = true;
      const k = chave(j.nome, j.curso);
      const antigo = ranking.find(r => r.chave === k);
      const recorde = !antigo || j.pontos > antigo.pontos;
      if (!antigo) ranking.push({ chave: k, nome: j.nome, curso: j.curso, pontos: j.pontos, acertos: j.acertos, total: j.perguntas.length, partidas: 1, quando: Date.now() });
      else { antigo.partidas++; if (recorde) Object.assign(antigo, { nome: j.nome, pontos: j.pontos, acertos: j.acertos, total: j.perguntas.length, quando: Date.now() }); }
      salvarJSON("ranking.json", ranking);
      ordenar();
      const posicao = ranking.findIndex(r => r.chave === k) + 1;
      const melhor = ranking[posicao - 1];
      fimInfo = { posicao, totalJogadores: ranking.length, recorde, melhor: melhor.pontos, acertos: j.acertos };
      setTimeout(() => jogos.delete(id), 60000);
    }
    avisar();
    json(res, 200, { correta, ganho, certa: certaNaTela, explicacao: q.explicacao || "", pontos: j.pontos, fim: j.fim, ...fimInfo });
  },

  "POST /api/zerar": async (req, res) => {
    if ((await corpo(req)).senha !== config.senhaAdmin) return json(res, 403, { erro: "Senha incorreta." });
    ranking = []; jogos.clear(); salvarJSON("ranking.json", ranking); banco = lerJSON("questoes.json", banco);
    transmitir(); json(res, 200, { ok: true });
  },
};

const tipos = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const rota = rotas[`${req.method} ${url.pathname}`];
  if (rota) return rota(req, res);
  // só estas páginas são servidas (config.json, com a senha, nunca sai do servidor)
  const paginas = { "/": "index.html", "/index.html": "index.html", "/telao": "telao.html", "/telao.html": "telao.html" };
  const arq = paginas[url.pathname];
  if (!arq) { res.writeHead(404); return res.end("Não encontrado"); }
  const caminho = path.join(DIR, arq);
  fs.readFile(caminho, (err, dados) => {
    if (err) { res.writeHead(404); return res.end("Não encontrado"); }
    res.writeHead(200, { "Content-Type": tipos[path.extname(caminho)] || "application/octet-stream" });
    res.end(dados);
  });
}).listen(config.porta, "0.0.0.0", () => {
  const ip = enderecoRede();
  console.log("\n  Desafio Itajubá Tech rodando!");
  console.log(`  Celulares (mesmo Wi-Fi):  http://${ip}:${config.porta}`);
  console.log(`  Telão / datashow:         http://localhost:${config.porta}/telao`);
  console.log(`  Banco: ${banco.length} questões · ${config.perguntasPorJogo} por jogo · ${config.tempoPorPergunta}s cada\n`);
});

// mantém conexões do telão vivas atrás de proxies/Wi-Fi
setInterval(() => { for (const r of telas) r.write(": ping\n\n"); }, 20000);

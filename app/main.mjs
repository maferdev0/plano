// Plano de escritorio: la cáscara. Arranca el servidor de Plano en este mismo proceso, abre una ventana con la interfaz,
// vive en la bandeja, arranca con el sistema si la persona quiere, y se actualiza desde los releases de GitHub.
// No hay nada de Plano acá: todo lo que importa sigue en server/ y client/. Esta carpeta solo sabe de ventanas.

import { app, BrowserWindow, Tray, Menu, nativeImage, shell, ipcMain, nativeTheme, dialog } from "electron";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const RAIZ = dirname(dirname(fileURLToPath(import.meta.url)));
const EMPAQUETADA = app.isPackaged;
const VERSION = app.getVersion();

// Los datos de Plano (registro de proyectos, configuración, clave) van en la carpeta de datos de la persona, no junto al
// programa: en Windows %APPDATA%\\Plano\\data, en macOS ~/Library/Application Support/Plano/data, en Linux ~/.config/Plano/data.
// Si la persona venía usando `npm run dev` con data/ en la carpeta del código, se le migra una vez para que no pierda nada.
const DATA = join(app.getPath("userData"), "data");
process.env.PLANO_DATA = DATA;
function migrarDatosViejos() {
  const viejo = join(RAIZ, "data");
  if (existsSync(join(DATA, "proyectos.json")) || !existsSync(join(viejo, "proyectos.json"))) return;
  try {
    mkdirSync(DATA, { recursive: true });
    for (const f of ["proyectos.json", "config.json"]) if (existsSync(join(viejo, f))) writeFileSync(join(DATA, f), readFileSync(join(viejo, f)));
  } catch {}
}

// Una sola instancia: si se abre otra vez, se muestra la ventana que ya hay.
if (!app.requestSingleInstanceLock()) app.quit();

let ventana = null, bandeja = null, puerto = null, saliendo = false;
const preferencias = {
  ruta: join(app.getPath("userData"), "escritorio.json"),
  leer() { try { return JSON.parse(readFileSync(this.ruta, "utf8")); } catch { return {}; } },
  guardar(c) { try { mkdirSync(dirname(this.ruta), { recursive: true }); writeFileSync(this.ruta, JSON.stringify({ ...this.leer(), ...c }, null, 2)); } catch {} },
};

// Colores de los botones de ventana (minimizar, maximizar, cerrar), que dibuja el sistema sobre la barra de la página:
// siguen al tema claro/oscuro de la interfaz; la página avisa cuando cambia.
const overlay = (oscuro) => ({ color: oscuro ? "#161618" : "#ffffff", symbolColor: oscuro ? "#e4e4e7" : "#3f3f46", height: 40 });

async function arrancarServidor() {
  migrarDatosViejos();
  // Recién actualizada, la app puede arrancar mientras el instalador todavía copia archivos: si falta un módulo, se
  // espera y se reintenta durante medio minuto antes de dar el error.
  let iniciar = null;
  for (let intento = 0; ; intento++) {
    try { ({ iniciar } = await import(new URL("../server/index.mjs", import.meta.url).href)); break; }
    catch (e) { if (e.code !== "ERR_MODULE_NOT_FOUND" || intento >= 10) throw e; await new Promise((r) => setTimeout(r, 3000)); }
  }
  const r = await iniciar(Number(process.env.PLANO_PUERTO || 4747), { buscarLibre: true });
  puerto = r.puerto;
  return puerto;
}

function crearVentana() {
  const p = preferencias.leer();
  const oscuro = nativeTheme.shouldUseDarkColors;
  ventana = new BrowserWindow({
    width: p.ancho || 1360, height: p.alto || 860, x: p.x, y: p.y, minWidth: 820, minHeight: 560,
    show: false, backgroundColor: oscuro ? "#161618" : "#ffffff",
    // el ícono de la ventana y de la barra de tareas; instalado lo pone el ejecutable, pero corriendo desde el código (electron .) sin esto se ve el de Electron
    icon: join(RAIZ, "build", process.platform === "win32" ? "icon.ico" : "icon.png"),
    titleBarStyle: "hidden", // la barra de título la dibuja la página; los botones de ventana quedan a cargo del sistema
    ...(process.platform === "darwin" ? { trafficLightPosition: { x: 14, y: 13 } } : { titleBarOverlay: overlay(oscuro) }),
    webPreferences: { preload: join(RAIZ, "app", "preload.cjs"), contextIsolation: true, sandbox: true, spellcheck: true },
  });
  ventana.loadURL(`http://localhost:${puerto}/`);
  ventana.once("ready-to-show", () => ventana.show());
  // los enlaces afuera de Plano (la app construida, la consola de Anthropic) van al navegador de la persona
  ventana.webContents.setWindowOpenHandler(({ url }) => { if (!url.startsWith(`http://localhost:${puerto}`)) { shell.openExternal(url); return { action: "deny" }; } return { action: "allow" }; });
  ventana.webContents.on("will-navigate", (e, url) => { if (!url.startsWith(`http://localhost:${puerto}`)) { e.preventDefault(); shell.openExternal(url); } });
  // cerrar la ventana no cierra Plano: queda en la bandeja, verificando construcciones y listo para abrir
  ventana.on("close", (e) => { if (!saliendo) { e.preventDefault(); ventana.hide(); } });
  const guardarTamano = () => { if (!ventana.isMaximized()) { const b = ventana.getBounds(); preferencias.guardar({ ancho: b.width, alto: b.height, x: b.x, y: b.y }); } };
  ventana.on("resize", guardarTamano); ventana.on("move", guardarTamano);
  if (p.maximizada) ventana.maximize();
  ventana.on("maximize", () => preferencias.guardar({ maximizada: true }));
  ventana.on("unmaximize", () => preferencias.guardar({ maximizada: false }));
}

function mostrar() {
  if (!ventana || ventana.isDestroyed()) crearVentana();
  else { if (ventana.isMinimized()) ventana.restore(); ventana.show(); ventana.focus(); }
}

function iconoBandeja() {
  const archivo = join(RAIZ, "app", "iconos", process.platform === "win32" ? "bandeja.ico" : process.platform === "darwin" ? "bandejaTemplate.png" : "bandeja.png");
  const img = nativeImage.createFromPath(archivo);
  return img.isEmpty() ? nativeImage.createEmpty() : img;
}

function crearBandeja() {
  bandeja = new Tray(iconoBandeja());
  bandeja.setToolTip(`Plano ${VERSION} · http://localhost:${puerto}`);
  const armarMenu = () => Menu.buildFromTemplate([
    { label: "Abrir Plano", click: mostrar },
    { label: `Abrir en el navegador (localhost:${puerto})`, click: () => shell.openExternal(`http://localhost:${puerto}/`) },
    { type: "separator" },
    { label: "Iniciar con el sistema", type: "checkbox", checked: app.getLoginItemSettings().openAtLogin, click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked, args: ["--oculto"] }) },
    { label: "Buscar actualizaciones", click: () => buscarActualizaciones(true) },
    { type: "separator" },
    { label: `Plano ${VERSION}`, enabled: false },
    { label: "Salir", click: () => { saliendo = true; app.quit(); } },
  ]);
  bandeja.setContextMenu(armarMenu());
  bandeja.on("click", mostrar);
  bandeja.on("right-click", () => bandeja.setContextMenu(armarMenu()));
}

// ---------- actualizaciones: desde los releases de GitHub, con electron-updater ----------
let actualizador = null;
async function prepararActualizador() {
  if (!EMPAQUETADA) return;
  try {
    const { autoUpdater } = require("electron-updater");
    actualizador = autoUpdater;
    actualizador.autoDownload = true;
    actualizador.autoInstallOnAppQuit = true;
    // cada paso va a la página, para que se vea qué está pasando (buscando, bajando con porcentaje, lista, error)
    actualizador.on("checking-for-update", () => avisarActualizacion({ estado: "buscando" }));
    actualizador.on("update-not-available", (info) => avisarActualizacion({ estado: "al-dia", version: info?.version, cuando: Date.now() }));
    actualizador.on("update-available", (info) => avisarActualizacion({ estado: "descargando", version: info.version, porcentaje: 0 }));
    actualizador.on("download-progress", (p) => avisarActualizacion({ estado: "descargando", version: estadoActualizacion.version, porcentaje: Math.round(p.percent || 0), bytes: p.transferred, total: p.total }));
    actualizador.on("update-downloaded", (info) => {
      // arrancando a medio instalar, Electron puede leer la versión vieja y "descargar" la que ya está: no es una actualización
      if (!esMayor(info.version, VERSION)) { avisarActualizacion({ estado: "al-dia", version: VERSION, cuando: Date.now() }); return; }
      avisarActualizacion({ estado: "lista", version: info.version });
      bandeja?.displayBalloon?.({ title: "Plano se actualizó", content: `La versión ${info.version} queda instalada al reiniciar Plano.` });
    });
    actualizador.on("error", (e) => { console.warn("[plano] actualizador:", e.message); avisarActualizacion({ estado: "error", error: e.message }); });
    setTimeout(() => buscarActualizaciones(false), 15000);
    setInterval(() => buscarActualizaciones(false), 6 * 60 * 60 * 1000);
  } catch (e) { console.warn("[plano] sin actualizador:", e.message); }
}
let estadoActualizacion = { estado: "sin-actualizador", version: null };
function esMayor(a, b) { const A = String(a || "").split(".").map(Number), B = String(b || "").split(".").map(Number); for (let i = 0; i < 3; i++) { if ((A[i] || 0) > (B[i] || 0)) return true; if ((A[i] || 0) < (B[i] || 0)) return false; } return false; }
function avisarActualizacion(datos) {
  estadoActualizacion = { ...estadoActualizacion, ...datos };
  ventana?.webContents.send("plano:actualizacion", estadoActualizacion);
}
async function buscarActualizaciones(aPedido) {
  if (!actualizador) { if (aPedido) dialog.showMessageBox({ message: "Las actualizaciones automáticas solo funcionan en la versión instalada.", detail: `Plano ${VERSION} se está ejecutando desde el código.` }); return; }
  try {
    const r = await actualizador.checkForUpdates();
    if (aPedido && (!r?.updateInfo || r.updateInfo.version === VERSION)) dialog.showMessageBox({ message: `Plano ${VERSION} es la última versión.` });
  } catch (e) {
    if (!aPedido) return;
    // un motivo en una frase; el volcado técnico, solo si se pide
    const m = String(e.message || "");
    const motivo = /latest\.yml|404/.test(m) ? "La versión nueva todavía se está compilando o publicando. Vuelva a intentar en unos minutos."
      : /ENOTFOUND|ECONNREFUSED|ERR_INTERNET|ETIMEDOUT|net::/.test(m) ? "No hay conexión con GitHub, donde se publican las versiones. Revise la conexión a internet."
      : "GitHub no respondió como se esperaba.";
    const r = await dialog.showMessageBox({ type: "warning", message: "No se pudo buscar actualizaciones.", detail: motivo, buttons: ["Aceptar", "Ver el detalle técnico"], defaultId: 0, cancelId: 0 });
    if (r.response === 1) dialog.showMessageBox({ type: "info", message: "Detalle técnico", detail: m.slice(0, 1500) });
  }
}

// ---------- lo que la página puede pedirle a la cáscara ----------
ipcMain.handle("plano:info", () => ({ escritorio: true, version: VERSION, plataforma: process.platform, puerto, empaquetada: EMPAQUETADA, datos: DATA }));
ipcMain.on("plano:tema", (_e, { oscuro }) => { if (ventana && process.platform !== "darwin") { try { ventana.setTitleBarOverlay(overlay(Boolean(oscuro))); } catch {} } });
ipcMain.on("plano:abrir-externo", (_e, url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); });
// La instalación se ve: el instalador muestra su ventana de progreso (no silencioso) y es él quien vuelve a abrir Plano
// cuando terminó de copiar todo, así no hay carrera entre el reinicio y la copia de archivos.
ipcMain.on("plano:reiniciar-para-actualizar", () => { saliendo = true; actualizador?.quitAndInstall(false, true); });
ipcMain.handle("plano:estado-actualizacion", () => estadoActualizacion);
ipcMain.handle("plano:buscar-actualizacion", async () => { if (!actualizador) return estadoActualizacion; try { await actualizador.checkForUpdates(); } catch {} return estadoActualizacion; });
ipcMain.on("plano:mostrar", mostrar); // un clic en un aviso trae la ventana aunque esté en la bandeja
ipcMain.handle("plano:elegir-carpeta", async () => {
  const r = await dialog.showOpenDialog(ventana, { properties: ["openDirectory", "createDirectory"], title: "Elija la carpeta del proyecto" });
  return r.canceled ? null : r.filePaths[0];
});

app.on("second-instance", mostrar);
app.on("activate", mostrar); // macOS: clic en el dock
app.on("before-quit", () => { saliendo = true; });
app.on("window-all-closed", () => { /* la bandeja sigue; se sale desde ahí */ });

app.whenReady().then(async () => {
  if (process.platform === "win32") app.setAppUserModelId("solutions.mafer.plano");
  try { await arrancarServidor(); }
  catch (e) { dialog.showErrorBox("Plano no pudo arrancar", e.message); app.quit(); return; }
  crearBandeja();
  if (!process.argv.includes("--oculto")) crearVentana();
  prepararActualizador();
});

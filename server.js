// Forzar zona horaria argentina para todas las fechas/horas del servidor
// (Railway corre en UTC — sin esto, las actas muestran horarios corridos 3 hs)
process.env.TZ = 'America/Argentina/Buenos_Aires';

const express = require('express');
const fetch = require('node-fetch');
const cors = require('cors');
const path = require('path');
const { Pool } = require('pg');
const crypto = require('crypto');
const QRCode = require('qrcode');
const {sendDocument, filename: pdfFilename} = require('./document-pdf');

const {controlEvidence, validCoordinates, escapeHtml} = require('./lib/control-evidence');
const {insertEvent,closeNoShow} = require('./lib/control-events');
const app = express();
const PORT = process.env.PORT || 3000;
// La firma de actas se sumó este día: no la pedimos retroactivamente para turnos previos ya cerrados
const FIRMA_ACTA_DESDE = '2026-07-31';
// Cuánto esperamos a que la IA arme el informe antes de cortar y avisar. Generar un informe
// completo suele tardar entre 30 y 90 segundos, así que el corte va bastante por encima.
const IA_TIMEOUT_MS = 3 * 60 * 1000;
const DAILY_API_KEY = process.env.DAILY_API_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
// Solo para convertir la dirección del domicilio en coordenadas. Nunca se manda al navegador.
const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const RESEND_FROM = process.env.RESEND_FROM || 'MEDGRUP <onboarding@resend.dev>';
// Ojo: las contraseñas se guardan cifradas con este secreto. Si en Railway no está definido se
// usa el de abajo, que es público; cambiarlo después invalida todas las contraseñas guardadas.
const SESSION_SECRET = process.env.SESSION_SECRET || 'medgrup-secret-2026';
if (!process.env.SESSION_SECRET) console.warn('⚠ SESSION_SECRET no está definido: las contraseñas usan el secreto por defecto');

const seguridad = require('./lib/security');
const {fallo, claveDebil, clientIp} = seguridad;
const EN_PRODUCCION = Boolean(process.env.RAILWAY_PUBLIC_DOMAIN || process.env.NODE_ENV === 'production');
// Railway pone un proxy delante: con esto req.ip es la IP real del visitante y no la del proxy,
// y nadie puede falsearla mandando su propio X-Forwarded-For.
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(seguridad.headers({ production: EN_PRODUCCION }));
app.use(cors(seguridad.corsOptions(process.env.ORIGENES_PERMITIDOS)));
app.use(express.json({ limit: '10mb', type: ['application/json', 'application/csp-report'], verify: (req, res, buf) => {
  if (req.originalUrl.startsWith('/api/webhooks/')) req.cuerpoCrudo = buf.toString('utf8');
} }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
// Las páginas del sitio público viven en laboral.medgrup.com.ar, pero sus archivos también están
// en public/ porque el sitio se arma desde acá. Si alguien (o Google) las pide en el dominio del
// portal, se lo manda al sitio público: así hay una sola versión de cada página y no compiten
// entre sí en los buscadores. En local se siguen sirviendo para poder previsualizarlas.
const PAGINAS_SITIO_PUBLICO = /^\/(medicina-laboral\.html|servicios\.html|propuesta\.html|contacto\.html|servicios\/[a-z0-9-]+\.html)$/;
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (!PAGINAS_SITIO_PUBLICO.test(req.path)) return next();
  if (['localhost', '127.0.0.1'].includes(req.hostname)) return next();
  const destino = req.path === '/medicina-laboral.html' ? '/' : req.path;
  res.redirect(301, 'https://laboral.medgrup.com.ar' + destino);
});

// Toda la app vive en un solo index.html (sin bundler ni nombres con hash): sin esto, el
// navegador podía quedarse con una copia vieja en caché y no mostrar los cambios ni con un
// deploy nuevo, hasta que alguien hacía un refresh forzado a mano. Con no-cache el navegador
// puede seguir guardando el archivo, pero tiene que revalidarlo contra el servidor en cada
// carga (con ETag, así que si no cambió no se vuelve a bajar entero).
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  }
}));

const ZONA_ARG = 'America/Argentina/Buenos_Aires';
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
// Postgres también corre en UTC en Railway. Sin esto, NOW() guarda el reloj UTC y to_char()
// arma los meses en UTC, así que una consulta de las 22 hs caía en el mes siguiente.
pool.on('connect', c => c.query(`SET TIME ZONE '${ZONA_ARG}'`));

const {hashPassword,verifyPassword}=require('./lib/passwords');
const nombreArchivoSeguro = n => String(n || 'archivo').replace(/[<>"'`&\\\u0000-\u001f]/g, '').trim().slice(0, 300) || 'archivo';
function generateToken() { return crypto.randomBytes(32).toString('hex'); }

// A pesar de la instrucción de no usar markdown, la IA a veces desliza un **texto** o __texto__
// de énfasis. Los informes imprimen estos campos tal cual llegan de la base, sin intérprete de
// markdown, así que quedaban los asteriscos/guiones sueltos (o una sola letra "marcada") en el
// documento final. Se le saca el marcador y se deja el texto limpio, sin negrita.
function limpiarMarkdown(s) {
  if (!s) return s;
  return String(s).replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1');
}

// Envío de emails transaccionales vía Resend (REST simple, sin SDK — mismo patrón que Daily/Anthropic)
async function enviarEmail(to, subject, html, options={}) {
  if (!RESEND_API_KEY && process.env.SMTP_PASSWORD) {
    try {
      const port=Number(process.env.SMTP_PORT)||587;
      const transport=require('nodemailer').createTransport({host:process.env.SMTP_HOST||'smtp.dreamhost.com',port,
        secure:port===465,requireTLS:port!==465,auth:{user:process.env.SMTP_USER||'administracion@medgrup.com.ar',pass:process.env.SMTP_PASSWORD},
        connectionTimeout:10000,socketTimeout:20000});
      const result=await transport.sendMail({from:process.env.SMTP_FROM||'MEDGRUP <administracion@medgrup.com.ar>',to,subject,html});
      return result.accepted?.length>0;
    }catch(e){console.error('smtp_send_failed',e.code||'SMTP_ERROR');return false;}
  }
  if (!RESEND_API_KEY) { console.error('email_provider_missing'); return false; }
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${RESEND_API_KEY}`, ...(options.idempotencyKey?{'Idempotency-Key':options.idempotencyKey}:{}) },
      timeout:20000,
      body: JSON.stringify({ from: RESEND_FROM, to: [to], subject, html })
    });
    if (!resp.ok) { console.error('email_provider_failed',resp.status); return false; }
    return true;
  } catch (err) { console.error('Error enviando email:', err.message); return false; }
}

const {email:validEmail,requireEmails,createCaseNotifications}=require('./lib/case-notifications');
const caseNotifications=createCaseNotifications({pool,send:enviarEmail,baseUrl:baseUrlApp});
const doctorReminders=require('./lib/doctor-reminders').createDoctorReminders({pool,send:enviarEmail,baseUrl:baseUrlApp,administrationEmail:'adm.medgrup@gmail.com'});

// QR de verificación pública embebido en los PDFs (informes y presupuestos)
async function generarQRDataUrl(numero) {
  try {
    const url = `${baseUrlApp()}/verificar/${encodeURIComponent(numero)}`;
    return await QRCode.toDataURL(url, { width: 140, margin: 1, color: { dark: '#1a2433', light: '#ffffff' } });
  } catch (err) { console.error('Error generando QR:', err.message); return null; }
}

const sessionStore=require('./lib/session-store').createSessionStore(pool);
const sessions=sessionStore.staff;
const empresaSessions=sessionStore.companies;

function authMiddleware(req, res, next) {
  const token = req.headers['x-session-token'];
  if (!token || !sessions[token]) return res.status(401).json({ error: 'No autorizado', needsLogin: true });
  req.usuario = sessions[token];
  next();
}

function adminMiddleware(req, res, next) {
  const token = req.headers['x-session-token'];
  if (!token || !sessions[token]) return res.status(401).json({ error: 'No autorizado', needsLogin: true });
  if (sessions[token].rol !== 'admin') return res.status(403).json({ error: 'Solo administradores' });
  req.usuario = sessions[token];
  next();
}

function empresaAuthMiddleware(req, res, next) {
  const token = req.headers['x-empresa-token'];
  if (!token || !empresaSessions[token]) return res.status(401).json({ error: 'No autorizado' });
  req.empresa = empresaSessions[token];
  next();
}

// Resource authorization is enforced independently of which buttons the UI displays.
app.use(async (req,res,next) => {
  const match = req.path.match(/^\/api\/(turnos\/([^/]+)|dictamenes\/(?:turno\/([^/]+)|([0-9]+)))(?:\/|$)/);
  if (!match) return next();
  const token = req.headers['x-session-token'];
  const company = req.headers['x-empresa-token'];
  const user = sessions[token];
  // Company access is subsequently checked by each document route's own middleware.
  if (!user) {
    if (empresaSessions[company] && req.method === 'GET') return next();
    return res.status(401).json({error:'No autorizado',needsLogin:true});
  }
  req.usuario = user;
  try {
    if (user.rol === 'admin') return next();
    let turnoId = match[2] || match[3];
    if (!turnoId && match[4]) {
      const d = (await pool.query('SELECT turno_id FROM dictamenes WHERE id=$1',[match[4]])).rows[0];
      if (!d) return res.status(404).json({error:'Informe no encontrado'});
      turnoId = d.turno_id;
    }
    if (!turnoId || !await puedeGestionarInformesDelTurno(turnoId,user)) return res.status(403).json({error:'No estás asignado a este turno'});
    next();
  } catch { res.status(500).json({error:'No se pudo comprobar el acceso'}); }
});


async function initDB() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS usuarios (
        id SERIAL PRIMARY KEY, nombre VARCHAR(200) NOT NULL,
        email VARCHAR(200) UNIQUE NOT NULL, password_hash VARCHAR(200) NOT NULL,
        rol VARCHAR(50) DEFAULT 'medico', activo BOOLEAN DEFAULT true, creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS medicos (
        id SERIAL PRIMARY KEY, nombre VARCHAR(200) NOT NULL,
        matricula VARCHAR(100), especialidad VARCHAR(100) DEFAULT 'Medicina Laboral',
        activo BOOLEAN DEFAULT true, creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS turnos (
        id VARCHAR(50) PRIMARY KEY, paciente VARCHAR(200) NOT NULL,
        fecha DATE NOT NULL, hora VARCHAR(20) NOT NULL, tipo VARCHAR(100),
        empresa VARCHAR(200), estado VARCHAR(50) DEFAULT 'pendiente',
        sala VARCHAR(200), link_paciente TEXT, link_medico TEXT,
        links_medicos JSONB, motivo TEXT, creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS dictamenes (
        id SERIAL PRIMARY KEY, numero VARCHAR(20) NOT NULL,
        turno_id VARCHAR(50) REFERENCES turnos(id), paciente VARCHAR(200),
        medico VARCHAR(200), empresa VARCHAR(200), fecha_consulta DATE,
        hora_inicio VARCHAR(100), duracion VARCHAR(100), diagnostico VARCHAR(100),
        diagnostico_desc VARCHAR(500), aptitud VARCHAR(50), dias_reposo INTEGER DEFAULT 0,
        derivacion VARCHAR(200), indicaciones TEXT, sala VARCHAR(200),
        paciente_dni VARCHAR(50), edad VARCHAR(20), obra_social VARCHAR(200),
        profesion VARCHAR(200), antecedentes TEXT, hallazgos TEXT, conclusion TEXT,
        matricula VARCHAR(100), especialidad VARCHAR(200), creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS turno_medicos (
        turno_id VARCHAR(50) REFERENCES turnos(id),
        medico_nombre VARCHAR(200), PRIMARY KEY (turno_id, medico_nombre)
      );
      CREATE TABLE IF NOT EXISTS eventos_turno (
        id SERIAL PRIMARY KEY, turno_id VARCHAR(50) REFERENCES turnos(id),
        tipo VARCHAR(50) NOT NULL, participante VARCHAR(200), creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS firmas_dictamen (
        id SERIAL PRIMARY KEY,
        dictamen_id INTEGER REFERENCES dictamenes(id),
        medico_nombre VARCHAR(200) NOT NULL,
        matricula VARCHAR(100),
        especialidad VARCHAR(200),
        firma_base64 TEXT,
        hash_contenido VARCHAR(100),
        ip VARCHAR(100),
        firmado_en TIMESTAMP DEFAULT NOW(),
        UNIQUE (dictamen_id, medico_nombre)
      );
      CREATE TABLE IF NOT EXISTS firmas_acta (
        id SERIAL PRIMARY KEY,
        turno_id VARCHAR(50) REFERENCES turnos(id),
        medico_nombre VARCHAR(200) NOT NULL,
        matricula VARCHAR(100),
        especialidad VARCHAR(200),
        firma_base64 TEXT,
        firmado_en TIMESTAMP DEFAULT NOW(),
        UNIQUE (turno_id, medico_nombre)
      );
      CREATE TABLE IF NOT EXISTS empresas_clientes (
        id SERIAL PRIMARY KEY,
        nombre VARCHAR(200) UNIQUE NOT NULL,
        email VARCHAR(200) UNIQUE NOT NULL,
        password_hash VARCHAR(200) NOT NULL,
        contacto VARCHAR(200),
        activo BOOLEAN DEFAULT true,
        creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS pacientes_empresa (
        id SERIAL PRIMARY KEY,
        empresa VARCHAR(200) NOT NULL,
        nombre VARCHAR(200) NOT NULL,
        telefono VARCHAR(50),
        activo BOOLEAN DEFAULT true,
        creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS reset_tokens (
        id SERIAL PRIMARY KEY,
        tipo VARCHAR(20) NOT NULL,
        email VARCHAR(200) NOT NULL,
        token VARCHAR(100) UNIQUE NOT NULL,
        expira_en TIMESTAMP NOT NULL,
        usado BOOLEAN DEFAULT false,
        creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS servicios_catalogo (
        id SERIAL PRIMARY KEY,
        nombre VARCHAR(200) NOT NULL,
        precio NUMERIC(12,2) DEFAULT 0,
        activo BOOLEAN DEFAULT true,
        creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS presupuestos (
        id SERIAL PRIMARY KEY,
        numero VARCHAR(20) NOT NULL,
        empresa VARCHAR(200) NOT NULL,
        contacto VARCHAR(200),
        fecha DATE NOT NULL DEFAULT CURRENT_DATE,
        validez_dias INTEGER DEFAULT 15,
        items JSONB NOT NULL DEFAULT '[]',
        subtotal NUMERIC(12,2) DEFAULT 0,
        total NUMERIC(12,2) DEFAULT 0,
        notas TEXT,
        estado VARCHAR(20) DEFAULT 'enviado',
        creado_por VARCHAR(200),
        creado_en TIMESTAMP DEFAULT NOW()
      );

      -- Control de ausentismo: la empresa abre un caso por cada trabajador ausente, MEDGRUP le
      -- asigna un profesional y termina en una entrevista con su informe. Se cobra por caso
      -- resuelto, por eso resuelto_en es lo que después alimenta la facturación del mes.
      CREATE TABLE IF NOT EXISTS casos_ausentismo (
        id SERIAL PRIMARY KEY,
        empresa_id INTEGER REFERENCES empresas_clientes(id),
        empresa_nombre VARCHAR(200) NOT NULL,
        trabajador_nombre VARCHAR(200) NOT NULL,
        trabajador_dni VARCHAR(50),
        trabajador_telefono VARCHAR(50),
        motivo TEXT,
        documentacion TEXT,
        estado VARCHAR(30) DEFAULT 'nuevo',
        profesional_id INTEGER REFERENCES medicos(id),
        turno_id VARCHAR(50) REFERENCES turnos(id),
        notas_admin TEXT,
        creado_en TIMESTAMP DEFAULT NOW(),
        resuelto_en TIMESTAMP
      );
      -- Registro de cada intento de ingreso a la entrevista con la ubicación reportada.
      -- Se guardan también los rechazados: sirven para auditar después.
      CREATE TABLE IF NOT EXISTS ingresos_ubicacion (
        id SERIAL PRIMARY KEY,
        caso_id INTEGER REFERENCES casos_ausentismo(id) ON DELETE CASCADE,
        turno_id VARCHAR(50),
        lat DOUBLE PRECISION,
        lng DOUBLE PRECISION,
        precision_metros DOUBLE PRECISION,
        distancia_metros DOUBLE PRECISION,
        resultado VARCHAR(30) NOT NULL,
        ip VARCHAR(60),
        creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ingresos_caso ON ingresos_ubicacion (caso_id);

      -- Los certificados que presenta el trabajador. Van aparte porque un caso puede tener
      -- varios (certificado inicial, prórrogas, estudios) y se suben en momentos distintos.
      CREATE TABLE IF NOT EXISTS certificados_ausentismo (
        id SERIAL PRIMARY KEY,
        caso_id INTEGER NOT NULL REFERENCES casos_ausentismo(id) ON DELETE CASCADE,
        nombre_archivo VARCHAR(300) NOT NULL,
        tipo_mime VARCHAR(100),
        tamano_bytes INTEGER,
        archivo_base64 TEXT NOT NULL,
        subido_por VARCHAR(200),
        creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_cert_caso ON certificados_ausentismo (caso_id);

      -- Un caso o un turno pueden terminar en más de un informe (un control y su seguimiento,
      -- una junta médica que se retoma más adelante, etc). Antes había que abrir un caso
      -- duplicado por cada informe, y la empresa terminaba viendo dos veces al mismo
      -- trabajador. Acá van los que ya vienen redactados fuera del sistema; los que se emiten
      -- desde la app siguen viviendo en dictamenes. Cuelga de un caso de ausentismo (caso_id)
      -- o directamente de un turno (turno_id) —junta médica, seguimiento, etc—: nunca de los dos.
      CREATE TABLE IF NOT EXISTS informes_ausentismo (
        id SERIAL PRIMARY KEY,
        caso_id INTEGER REFERENCES casos_ausentismo(id) ON DELETE CASCADE,
        turno_id VARCHAR(50) REFERENCES turnos(id) ON DELETE CASCADE,
        titulo VARCHAR(300),
        nombre_archivo VARCHAR(300) NOT NULL,
        tipo_mime VARCHAR(100),
        tamano_bytes INTEGER,
        archivo_base64 TEXT NOT NULL,
        subido_por VARCHAR(200),
        creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_informes_caso ON informes_ausentismo (caso_id);
      -- El índice de turno_id se crea más abajo, en el loop de migraciones: acá la columna
      -- todavía no existe en una base ya desplegada (CREATE TABLE IF NOT EXISTS es un no-op
      -- si la tabla ya está creada), así que crearlo en este mismo bloque rompía el arranque.

      CREATE INDEX IF NOT EXISTS idx_casos_empresa   ON casos_ausentismo (empresa_nombre);
      CREATE INDEX IF NOT EXISTS idx_casos_estado    ON casos_ausentismo (estado);
      CREATE INDEX IF NOT EXISTS idx_casos_prof      ON casos_ausentismo (profesional_id);

      -- Reuniones de empresa/negocios: comparten la infraestructura de videollamada (Daily.co)
      -- con los turnos médicos, pero es un módulo aparte, sin dictamen ni acta. Los invitados
      -- son gente suelta cargada a mano (no necesariamente pacientes ni empresas clientes).
      CREATE TABLE IF NOT EXISTS reuniones (
        id VARCHAR(50) PRIMARY KEY,
        titulo VARCHAR(300) NOT NULL,
        fecha DATE NOT NULL,
        hora VARCHAR(20) NOT NULL,
        motivo TEXT,
        estado VARCHAR(30) DEFAULT 'pendiente',
        sala VARCHAR(200),
        link_organizador TEXT,
        creado_por VARCHAR(200),
        creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS reunion_invitados (
        id SERIAL PRIMARY KEY,
        reunion_id VARCHAR(50) NOT NULL REFERENCES reuniones(id) ON DELETE CASCADE,
        nombre VARCHAR(200) NOT NULL,
        email VARCHAR(200),
        telefono VARCHAR(50),
        link TEXT,
        email_enviado BOOLEAN DEFAULT false,
        creado_en TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_reunion_invitados_reunion ON reunion_invitados (reunion_id);

      -- Seguimientos: pacientes crónicos o de caso largo, que pasan por varios controles hasta
      -- una posible junta médica. El paciente no existe como entidad (es un nombre suelto en
      -- cada turno y cada caso), así que el legajo junta a mano lo que es de la misma persona:
      -- cada vínculo apunta a un turno o a un caso de ausentismo, nunca a los dos.
      CREATE TABLE IF NOT EXISTS seguimientos (
        id SERIAL PRIMARY KEY,
        paciente_nombre VARCHAR(200) NOT NULL,
        paciente_dni VARCHAR(50),
        empresa VARCHAR(200),
        diagnostico TEXT,
        notas TEXT,
        estado VARCHAR(30) DEFAULT 'en_seguimiento',
        creado_por VARCHAR(200),
        creado_en TIMESTAMPTZ DEFAULT NOW(),
        cerrado_en TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS seguimiento_vinculos (
        id SERIAL PRIMARY KEY,
        seguimiento_id INTEGER NOT NULL REFERENCES seguimientos(id) ON DELETE CASCADE,
        turno_id VARCHAR(50) REFERENCES turnos(id) ON DELETE CASCADE,
        caso_id INTEGER REFERENCES casos_ausentismo(id) ON DELETE CASCADE,
        creado_en TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (seguimiento_id, turno_id),
        UNIQUE (seguimiento_id, caso_id)
      );
      CREATE INDEX IF NOT EXISTS idx_seg_vinc_turno ON seguimiento_vinculos (turno_id);
      CREATE INDEX IF NOT EXISTS idx_seg_vinc_caso  ON seguimiento_vinculos (caso_id);
      CREATE TABLE IF NOT EXISTS configuracion (
        clave VARCHAR(100) PRIMARY KEY,
        valor TEXT NOT NULL,
        actualizado_en TIMESTAMPTZ DEFAULT NOW()
      );
      -- Lo que la IA leyó de cada certificado o informe adjunto: se lee una vez y queda.
      CREATE TABLE IF NOT EXISTS lecturas_ia (
        id SERIAL PRIMARY KEY,
        clase VARCHAR(20) NOT NULL,
        archivo_id INTEGER NOT NULL,
        datos JSONB NOT NULL,
        modelo VARCHAR(60),
        creado_en TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (clase, archivo_id)
      );
    `);

    // Primer arranque con la base vacía: se crea un admin para poder entrar. La contraseña sale
    // de ADMIN_PASSWORD_INICIAL o se genera al azar y se muestra una sola vez en el log; nunca
    // está escrita en el código (el repositorio es público).
    const hayAdmin = await client.query(`SELECT 1 FROM usuarios WHERE rol='admin' LIMIT 1`);
    if (!hayAdmin.rows.length) {
      const inicial = process.env.ADMIN_PASSWORD_INICIAL || crypto.randomBytes(9).toString('base64url');
      await client.query(
        `INSERT INTO usuarios (nombre, email, password_hash, rol) VALUES ('Administrador','adm.medgrup@gmail.com',$1,'admin')
         ON CONFLICT (email) DO NOTHING`, [hashPassword(inicial)]);
      if (!process.env.ADMIN_PASSWORD_INICIAL) console.log(`⚠ Admin inicial creado: adm.medgrup@gmail.com / ${inicial} — cambiala al entrar`);
    }

    await client.query(`
      INSERT INTO medicos (nombre, matricula, especialidad)
      SELECT 'Dr. Barboza, Raúl','MN 102128 / MP 603','Psiquiatra Forense y Médico del Trabajo'
      WHERE NOT EXISTS (SELECT 1 FROM medicos WHERE nombre='Dr. Barboza, Raúl');
      INSERT INTO medicos (nombre, matricula, especialidad)
      SELECT 'Dr. Muroni, Esteban','MP 5558','Medicina Laboral'
      WHERE NOT EXISTS (SELECT 1 FROM medicos WHERE nombre='Dr. Muroni, Esteban');
    `);
    await client.query(`UPDATE medicos SET matricula='MP 5558' WHERE nombre='Dr. Muroni, Esteban' AND (matricula IS NULL OR matricula='')`).catch(()=>{});
    // Fix matrículas correctas si fueron cargadas mal inicialmente
    await client.query(`UPDATE medicos SET matricula='MN 102128 / MP 603', especialidad='Psiquiatra Forense y Médico del Trabajo' WHERE nombre='Dr. Barboza, Raúl' AND matricula='MP 12.847'`).catch(()=>{});

    // Columnas extendidas para informe IA (estructura 6 secciones)
    for (const q2 of [
      `ALTER TABLE IF EXISTS turnos ADD COLUMN IF NOT EXISTS diagnostico_previo TEXT`,
      `ALTER TABLE IF EXISTS turnos ADD COLUMN IF NOT EXISTS dias_reposo_previo INTEGER DEFAULT 0`,
      `ALTER TABLE IF EXISTS turnos ADD COLUMN IF NOT EXISTS medico_tratante VARCHAR(300)`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS apellido_nombre VARCHAR(300)`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS fecha_nacimiento VARCHAR(50)`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS lugar_nacimiento VARCHAR(200)`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS estado_civil VARCHAR(200)`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS estudios VARCHAR(200)`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS puesto VARCHAR(200)`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS antiguedad VARCHAR(100)`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS situacion_licencia TEXT`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS metodologia TEXT`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS analisis TEXT`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS diagnostico_cie VARCHAR(200)`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS firma_doctor TEXT`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS informe_completo TEXT`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS informe_editado TEXT`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS pdf_firmado TEXT`,
      `ALTER TABLE IF EXISTS seguimientos ADD COLUMN IF NOT EXISTS resumen_ia TEXT`,
      `ALTER TABLE IF EXISTS casos_ausentismo ADD COLUMN IF NOT EXISTS caso_anterior_id INTEGER REFERENCES casos_ausentismo(id) ON DELETE SET NULL`,
      `ALTER TABLE IF EXISTS seguimientos ADD COLUMN IF NOT EXISTS resumen_ia_en TIMESTAMPTZ`,
      `ALTER TABLE IF EXISTS seguimientos ADD COLUMN IF NOT EXISTS resumen_ia_firma VARCHAR(64)`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS pdf_firmado_nombre VARCHAR(300)`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS pdf_firmado_fecha TIMESTAMPTZ`,
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS aptitud_texto VARCHAR(500)`,
      // Hay evaluaciones que no incluyen examen del estado mental. Con esto la sección se
      // apaga para ese informe y no vuelve aunque se regenere con la IA.
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS sin_semiologico BOOLEAN DEFAULT false`,
      // Hay informes (ej. análisis de encuadre legal de licencias) que no son una evaluación
      // de aptitud laboral: con esto el recuadro de aptitud/reposo no se imprime para ese informe.
      `ALTER TABLE IF EXISTS dictamenes ADD COLUMN IF NOT EXISTS sin_aptitud BOOLEAN DEFAULT false`,
      // Control domiciliario: el reposo es en el domicilio del trabajador, así que el caso
      // guarda esa dirección, sus coordenadas y con cuánto margen se considera "en casa".
      `ALTER TABLE IF EXISTS casos_ausentismo ADD COLUMN IF NOT EXISTS domicilio VARCHAR(400)`,
      `ALTER TABLE IF EXISTS casos_ausentismo ADD COLUMN IF NOT EXISTS domicilio_lat DOUBLE PRECISION`,
      `ALTER TABLE IF EXISTS casos_ausentismo ADD COLUMN IF NOT EXISTS excepcion_geo BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE IF EXISTS casos_ausentismo ADD COLUMN IF NOT EXISTS domicilio_lng DOUBLE PRECISION`,
      `ALTER TABLE IF EXISTS casos_ausentismo ADD COLUMN IF NOT EXISTS radio_metros INTEGER DEFAULT 300`,
      // El link que se le manda al trabajador no puede ser adivinable: el id del turno sí lo es
      `ALTER TABLE IF EXISTS casos_ausentismo ADD COLUMN IF NOT EXISTS token_ingreso VARCHAR(64)`,
      // No todo control domiciliario es por ausentismo: el mismo circuito (verificar que el
      // trabajador está en su casa) sirve para el seguimiento por examen periódico. De esto
      // depende únicamente cómo se nombra el control en la agenda, el acta y el informe.
      `ALTER TABLE IF EXISTS casos_ausentismo ADD COLUMN IF NOT EXISTS tipo_control VARCHAR(30) DEFAULT 'ausentismo'`,
      // El control de ausentismo vale porque es sorpresa: se dispara en cualquier momento y no
      // hay horario pactado. El acta y el informe tienen que llevar el instante real en que se
      // inició, no el casillero horario que el turno necesita para existir en la agenda.
      `ALTER TABLE IF EXISTS casos_ausentismo ADD COLUMN IF NOT EXISTS control_iniciado_en TIMESTAMP`,
      `ALTER TABLE IF EXISTS turnos ADD COLUMN IF NOT EXISTS telefono VARCHAR(50)`,
      `ALTER TABLE IF EXISTS turnos ADD COLUMN IF NOT EXISTS modalidad VARCHAR(20) DEFAULT 'telemedicina'`,
      // Independiente de "modalidad" (que solo decide si se crea sala de Daily): esto decide si
      // la paciente estuvo físicamente presente — de eso depende el estilo del acta (declaración
      // jurada vs. registro de eventos) y si hace falta capturarle la firma.
      `ALTER TABLE IF EXISTS turnos ADD COLUMN IF NOT EXISTS paciente_presencial BOOLEAN DEFAULT false`,
      // Independiente de si estuvo presente: hay juntas donde la paciente comparece pero el acta
      // la suscriben solo los profesionales. Con esto se le saca el renglón de firma sin dejar
      // de ser una declaración jurada.
      `ALTER TABLE IF EXISTS turnos ADD COLUMN IF NOT EXISTS firma_paciente BOOLEAN DEFAULT true`,
      `ALTER TABLE IF EXISTS firmas_acta ADD COLUMN IF NOT EXISTS es_paciente BOOLEAN DEFAULT false`,
      `ALTER TABLE IF EXISTS firmas_acta ADD COLUMN IF NOT EXISTS capturada_por VARCHAR(200)`,
      `ALTER TABLE IF EXISTS medicos ADD COLUMN IF NOT EXISTS telefono VARCHAR(50)`,
      `ALTER TABLE IF EXISTS medicos ADD COLUMN IF NOT EXISTS firma_guardada TEXT`,
      // Generaliza los informes adicionales de "solo casos de ausentismo" a cualquier turno
      // (junta médica, seguimiento, etc): caso_id deja de ser obligatorio y se suma turno_id.
      `ALTER TABLE IF EXISTS informes_ausentismo ALTER COLUMN caso_id DROP NOT NULL`,
      `ALTER TABLE IF EXISTS informes_ausentismo ADD COLUMN IF NOT EXISTS turno_id VARCHAR(50) REFERENCES turnos(id) ON DELETE CASCADE`,
      `CREATE INDEX IF NOT EXISTS idx_informes_turno ON informes_ausentismo (turno_id)`,
    ]) await client.query(q2).catch(()=>{});

    // Fix columnas
    for (const q of [
      `ALTER TABLE IF EXISTS dictamenes ALTER COLUMN hora_inicio TYPE VARCHAR(100)`,
      `ALTER TABLE IF EXISTS dictamenes ALTER COLUMN duracion TYPE VARCHAR(100)`,
      `ALTER TABLE IF EXISTS dictamenes ALTER COLUMN derivacion TYPE VARCHAR(200)`,
      `ALTER TABLE IF EXISTS turnos ALTER COLUMN hora TYPE VARCHAR(20)`,
    ]) await client.query(q).catch(()=>{});

    // La razón social correcta es C.E.Me.P S.R.L, no "CEMEP". El nombre viaja como texto por
    // seis tablas y es lo que une a la empresa con sus casos: si se corrige solo en el
    // desplegable, los casos nuevos dejan de aparecer en su portal. Se renombra en todas.
    for (const q of [
      `UPDATE empresas_clientes SET nombre='C.E.Me.P S.R.L'
         WHERE nombre='CEMEP' AND NOT EXISTS (SELECT 1 FROM empresas_clientes WHERE nombre='C.E.Me.P S.R.L')`,
      `UPDATE casos_ausentismo  SET empresa_nombre='C.E.Me.P S.R.L' WHERE empresa_nombre='CEMEP'`,
      `UPDATE turnos            SET empresa='C.E.Me.P S.R.L' WHERE empresa='CEMEP'`,
      `UPDATE dictamenes        SET empresa='C.E.Me.P S.R.L' WHERE empresa='CEMEP'`,
      `UPDATE pacientes_empresa SET empresa='C.E.Me.P S.R.L' WHERE empresa='CEMEP'`,
      `UPDATE presupuestos      SET empresa='C.E.Me.P S.R.L' WHERE empresa='CEMEP'`,
    ]) await client.query(q).catch(err => console.error('No se pudo renombrar CEMEP:', err.message));

    // Prieto Romina Noemi fue creado como "Control de licencia", aunque corresponde al
    // circuito de ausentismo. Se corrige solo ese registro por nombre y tipo para conservar
    // el mismo turno, sus links y su caso asociado.
    await client.query(`
      UPDATE turnos
         SET tipo='Control de ausentismo'
       WHERE UPPER(TRIM(paciente)) LIKE 'PRIETO ROMINA%'
         AND tipo='Control de licencia'
    `).catch(err => console.error('No se pudo corregir el tipo de control de Prieto:', err.message));

    await client.query(`CREATE TABLE IF NOT EXISTS dictamen_revisiones (
      id BIGSERIAL PRIMARY KEY, dictamen_id INTEGER NOT NULL, contenido JSONB NOT NULL,
      firmas JSONB NOT NULL, editado_por TEXT NOT NULL, creado_en TIMESTAMPTZ DEFAULT NOW())`);
    await migrarTimestampsAZonaHoraria(client);

    console.log('✓ Base de datos lista');
  } catch (err) { console.error('Error DB:', err.message); } finally { client.release(); }
}

// Las columnas de fecha/hora nacieron como TIMESTAMP sin zona horaria. Postgres las guardaba
// con el reloj UTC de Railway y Node las leía como si ya fueran hora argentina, así que todo
// quedaba 3 horas adelantado: un acta firmada a las 23:41 se imprimía a las 02:41 del día
// siguiente. Pasarlas a TIMESTAMPTZ diciendo que lo guardado era UTC corrige el historial y
// deja de haber ambigüedad de acá en adelante.
// Es idempotente: una vez convertida, la columna ya no aparece en la consulta.
async function migrarTimestampsAZonaHoraria(client) {
  const pendientes = await client.query(`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND data_type = 'timestamp without time zone'
    ORDER BY table_name, column_name`);
  if (!pendientes.rows.length) return;

  for (const { table_name, column_name } of pendientes.rows) {
    try {
      await client.query(
        `ALTER TABLE "${table_name}" ALTER COLUMN "${column_name}" TYPE TIMESTAMPTZ
         USING "${column_name}" AT TIME ZONE 'UTC'`);
      console.log(`  · ${table_name}.${column_name} pasó a TIMESTAMPTZ`);
    } catch (err) {
      console.error(`  ⚠ no se pudo convertir ${table_name}.${column_name}:`, err.message);
    }
  }
  console.log(`✓ ${pendientes.rows.length} columna(s) de fecha/hora corregidas a hora argentina`);
}

const authAttempts=new Map();
app.use((req,res,next)=>{
  if(req.method!=='POST'||!['/api/login','/api/empresa/login','/api/forgot-password','/api/empresa/forgot-password'].includes(req.path))return next();
  const key=req.path+'|'+String(req.body.email||'').trim().toLowerCase();
  const now=Date.now();let record=authAttempts.get(key);
  if(!record||record.until<=now){record={count:0,until:now+10*60*1000};authAttempts.set(key,record);}
  if(++record.count>15){res.setHeader('Retry-After',Math.ceil((record.until-now)/1000));return res.status(429).json({error:'Demasiados intentos. Esperá unos minutos antes de volver a intentar.'});}
  if(authAttempts.size>5000)for(const [k,v] of authAttempts)if(v.until<=now)authAttempts.delete(k);
  next();
});
// Además del límite por cuenta, uno por IP: frena a quien prueba muchas cuentas distintas.
const limiteAcceso = seguridad.rateLimit({ name: 'acceso', windowMs: 10 * 60 * 1000, max: 40 });
app.use(['/api/login', '/api/empresa/login', '/api/forgot-password', '/api/empresa/forgot-password', '/api/reset-password'], limiteAcceso);
// Los enlaces personales no tienen usuario ni contraseña: el límite evita que se prueben al azar.
const limiteEnlaces = seguridad.rateLimit({ name: 'enlaces', windowMs: 5 * 60 * 1000, max: 120,
  message: 'Demasiados intentos desde esta conexión. Esperá unos minutos y volvé a abrir tu enlace.' });
app.use(['/api/ingreso', '/verificar', '/i'], limiteEnlaces);
// El chat consulta mensajes nuevos cada pocos segundos y puede haber varias personas detrás de
// una misma conexión (una oficina, una clínica): el tope es alto y solo frena un abuso evidente.
app.use(['/api/chat/paciente', '/api/acceso-medico'], seguridad.rateLimit({ name: 'atencion', windowMs: 5 * 60 * 1000, max: 3000 }));
app.post('/api/csp-informe', seguridad.rateLimit({ name: 'csp', windowMs: 60 * 1000, max: 30 }), (req, res) => {
  const r = req.body?.['csp-report'] || {};
  if (r['violated-directive']) console.warn('csp_informe', String(r['violated-directive']).slice(0, 80), String(r['blocked-uri'] || '').slice(0, 120));
  res.status(204).end();
});
const auditoria = seguridad.createAudit({ pool, identify: req => {
  const u = sessions[req.headers['x-session-token']]; if (u) return { tipo: u.rol === 'admin' ? 'admin' : 'medico', id: u.id, nombre: u.nombre };
  const e = empresaSessions[req.headers['x-empresa-token']]; if (e) return { tipo: 'empresa', id: e.id, nombre: e.nombre };
  if (req.headers['x-medico-invitacion']) return { tipo: 'medico_invitado' };
  if (req.headers['x-chat-token'] || req.path.startsWith('/api/ingreso/')) return { tipo: 'paciente' };
  return null;
} });
app.use(auditoria.middleware);
app.get('/api/admin/auditoria', adminMiddleware, async (req, res) => {
  try {
    const limite = Math.min(Math.max(parseInt(req.query.limite, 10) || 100, 1), 500);
    const r = await pool.query('SELECT id,creado_en,actor_tipo,actor,accion,ruta,estado,ip FROM auditoria ORDER BY id DESC LIMIT $1', [limite]);
    res.json({ ok: true, registros: r.rows });
  } catch (err) { fallo(res, err); }
});

// ===== AUTH MEDGRUP =====
app.post('/api/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const r = await pool.query('SELECT * FROM usuarios WHERE LOWER(email)=LOWER($1) AND activo=true', [email.trim()]);
    if (!r.rows.length || !verifyPassword(password.trim(),r.rows[0].password_hash,SESSION_SECRET)) return res.status(401).json({ error: 'Email o contraseña incorrectos' });
    const u = r.rows[0];
    if(!u.password_hash.startsWith('scrypt$')) await pool.query('UPDATE usuarios SET password_hash=$1 WHERE id=$2',[hashPassword(password.trim()),u.id]);
    const token = await sessionStore.create('staff',{id:u.id,nombre:u.nombre,email:u.email,rol:u.rol});
    res.json({ ok: true, token, usuario: { nombre: u.nombre, email: u.email, rol: u.rol } });
  } catch (err) { fallo(res, err); }
});
app.post('/api/logout', async (req,res)=>{try{if(req.headers['x-session-token'])await sessionStore.remove('staff',req.headers['x-session-token']);res.json({ok:true});}catch{res.status(500).json({error:'No se pudo cerrar la sesión'});}});
app.get('/api/me', authMiddleware, (req, res) => res.json({ ok: true, usuario: req.usuario }));

// ===== AUTH EMPRESAS =====
app.post('/api/empresa/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const r = await pool.query('SELECT * FROM empresas_clientes WHERE LOWER(email)=LOWER($1) AND activo=true', [email.trim()]);
    if (!r.rows.length || !verifyPassword(password.trim(),r.rows[0].password_hash,SESSION_SECRET)) return res.status(401).json({ error: 'Email o contraseña incorrectos' });
    const e = r.rows[0];
    if(!e.password_hash.startsWith('scrypt$')) await pool.query('UPDATE empresas_clientes SET password_hash=$1 WHERE id=$2',[hashPassword(password.trim()),e.id]);
    const token = await sessionStore.create('company',{id:e.id,nombre:e.nombre,email:e.email});
    res.json({ ok: true, token, empresa: { nombre: e.nombre, email: e.email } });
  } catch (err) { fallo(res, err); }
});
app.post('/api/empresa/logout', async(req,res)=>{try{if(req.headers['x-empresa-token'])await sessionStore.remove('company',req.headers['x-empresa-token']);res.json({ok:true});}catch{res.status(500).json({error:'No se pudo cerrar la sesión'});}});

// ===== RECUPERAR CONTRASEÑA (médicos/admin y empresas comparten la misma tabla de tokens) =====
function baseUrlApp() {
  return process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : 'http://localhost:' + PORT;
}

const huellaToken = t => crypto.createHash('sha256').update(String(t)).digest('hex');
async function iniciarResetPassword(tipo, tabla, email) {
  const r = await pool.query(`SELECT nombre, email FROM ${tabla} WHERE LOWER(email)=LOWER($1) AND activo=true`, [email.trim()]);
  if (!r.rows.length) return; // no revelamos si el email existe o no
  const u = r.rows[0];
  const token = generateToken();
  const expira = new Date(Date.now() + 60 * 60 * 1000); // 1 hora
  // En la base queda solo la huella del token: quien lea la tabla no puede usar el enlace.
  await pool.query('UPDATE reset_tokens SET usado=true WHERE LOWER(email)=LOWER($1) AND tipo=$2 AND usado=false', [u.email, tipo]);
  await pool.query('INSERT INTO reset_tokens (tipo,email,token,expira_en) VALUES ($1,$2,$3,$4)', [tipo, u.email, huellaToken(token), expira]);
  const link = `${baseUrlApp()}/?reset_token=${token}`;
  await enviarEmail(u.email, 'Recuperar contraseña — MEDGRUP', `
    <div style="font-family:sans-serif;color:#1a2433;">
      <p>Hola ${escapeHtml(u.nombre)},</p>
      <p>Recibimos un pedido para restablecer tu contraseña en MEDGRUP. Hacé clic en el siguiente link para elegir una nueva (válido por 1 hora):</p>
      <p><a href="${link}" style="background:#3a6ea8;color:white;padding:10px 18px;border-radius:8px;text-decoration:none;display:inline-block;">Elegir nueva contraseña</a></p>
      <p style="font-size:12px;color:#5a6575;">Si no fuiste vos, ignorá este email — tu contraseña actual sigue funcionando.</p>
    </div>`);
}

app.post('/api/forgot-password', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Falta el email' });
  try { await iniciarResetPassword('usuario', 'usuarios', email); }
  catch (err) { console.error('Error en forgot-password:', err.message); }
  res.json({ ok: true, mensaje: 'Si el email existe en nuestro sistema, te enviamos un link para recuperar tu contraseña.' });
});

app.post('/api/empresa/forgot-password', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Falta el email' });
  try { await iniciarResetPassword('empresa', 'empresas_clientes', email); }
  catch (err) { console.error('Error en empresa/forgot-password:', err.message); }
  res.json({ ok: true, mensaje: 'Si el email existe en nuestro sistema, te enviamos un link para recuperar tu contraseña.' });
});

app.post('/api/reset-password', async (req, res) => {
  const { token, password } = req.body;
  if (!token || typeof token !== 'string') return res.status(400).json({ error: 'El link expiró o ya fue usado. Pedí uno nuevo.' });
  const debil = claveDebil(password);
  if (debil) return res.status(400).json({ error: debil });
  try {
    // Acepta también los tokens emitidos antes de guardar la huella, hasta que venzan (1 hora).
    const r = await pool.query(`SELECT * FROM reset_tokens WHERE token IN ($1,$2) AND usado=false AND expira_en > NOW()`, [huellaToken(token), token]);
    if (!r.rows.length) return res.status(400).json({ error: 'El link expiró o ya fue usado. Pedí uno nuevo.' });
    const row = r.rows[0];
    const tabla = row.tipo === 'empresa' ? 'empresas_clientes' : 'usuarios';
    await pool.query(`UPDATE ${tabla} SET password_hash=$1 WHERE LOWER(email)=LOWER($2)`, [hashPassword(password), row.email]);
    await pool.query('UPDATE reset_tokens SET usado=true WHERE id=$1', [row.id]);
    // Quien recupera la contraseña suele hacerlo porque la perdió o se la robaron: se cierran
    // las sesiones abiertas de esa cuenta para que nadie siga adentro con la clave anterior.
    await sessionStore.removeByEmail(row.tipo === 'empresa' ? 'company' : 'staff', row.email).catch(() => {});
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// Turnos de la empresa (por nombre que ya está en el campo empresa del turno)
app.get('/api/empresa/mis-turnos', empresaAuthMiddleware, async (req, res) => {
  try {
    const nombre = req.empresa.nombre;
    const r = await pool.query(`
      SELECT t.id,t.paciente,t.empresa,t.estado,t.fecha,t.hora,t.tipo,t.modalidad,
        COALESCE(array_agg(tm.medico_nombre) FILTER (WHERE tm.medico_nombre IS NOT NULL), '{}') as medicos,
        (SELECT json_agg(d.*) FROM dictamenes d WHERE d.turno_id=t.id) as dictamenes_data,
        (SELECT COUNT(*) FROM informes_ausentismo i WHERE i.turno_id=t.id) as informes_extra
      FROM turnos t
      LEFT JOIN turno_medicos tm ON t.id=tm.turno_id
      WHERE t.empresa=$1
      GROUP BY t.id
      ORDER BY t.fecha DESC, t.hora DESC
    `, [nombre]);
    res.json({ ok: true, turnos: r.rows });
  } catch (err) { fallo(res, err); }
});

// Lista simple de nombres de empresas activas (para selects, accesible a cualquier usuario logueado)
app.get('/api/empresas-nombres', authMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT nombre FROM empresas_clientes WHERE activo=true ORDER BY nombre');
    res.json({ ok: true, empresas: r.rows.map(x => x.nombre) });
  } catch (err) { fallo(res, err); }
});

// ===== PACIENTES / TRABAJADORES POR EMPRESA =====
// Lectura: cualquier usuario logueado (se usa para autocompletar al crear un turno).
// Escritura: solo admin.
app.get('/api/pacientes-empresa', authMiddleware, async (req, res) => {
  const empresa = (req.query.empresa || '').trim();
  if (!empresa) return res.status(400).json({ error: 'Falta la empresa' });
  try {
    const r = await pool.query('SELECT * FROM pacientes_empresa WHERE empresa=$1 AND activo=true ORDER BY nombre', [empresa]);
    res.json({ ok: true, pacientes: r.rows });
  } catch (err) { fallo(res, err); }
});

app.post('/api/admin/pacientes-empresa', adminMiddleware, async (req, res) => {
  const { empresa, nombre, telefono } = req.body;
  if (!empresa || !nombre) return res.status(400).json({ error: 'Empresa y nombre son obligatorios' });
  try {
    const r = await pool.query(
      'INSERT INTO pacientes_empresa (empresa,nombre,telefono) VALUES ($1,$2,$3) RETURNING *',
      [empresa.trim(), nombre.trim(), (telefono||'').trim()]
    );
    res.json({ ok: true, paciente: r.rows[0] });
  } catch (err) { fallo(res, err); }
});

app.patch('/api/admin/pacientes-empresa/:id', adminMiddleware, async (req, res) => {
  const { nombre, telefono } = req.body;
  try {
    await pool.query(
      'UPDATE pacientes_empresa SET nombre=COALESCE($1,nombre), telefono=COALESCE($2,telefono) WHERE id=$3',
      [nombre||null, telefono!==undefined?telefono:null, req.params.id]
    );
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

app.delete('/api/admin/pacientes-empresa/:id', adminMiddleware, async (req, res) => {
  try {
    await pool.query('UPDATE pacientes_empresa SET activo=false WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// ===== CATÁLOGO DE SERVICIOS (para armar presupuestos) =====
app.get('/api/servicios-catalogo', authMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM servicios_catalogo WHERE activo=true ORDER BY nombre');
    res.json({ ok: true, servicios: r.rows });
  } catch (err) { fallo(res, err); }
});
app.post('/api/admin/servicios-catalogo', adminMiddleware, async (req, res) => {
  const { nombre, precio } = req.body;
  if (!nombre) return res.status(400).json({ error: 'Falta el nombre del servicio' });
  try {
    const r = await pool.query('INSERT INTO servicios_catalogo (nombre,precio) VALUES ($1,$2) RETURNING *', [nombre.trim(), parseFloat(precio)||0]);
    res.json({ ok: true, servicio: r.rows[0] });
  } catch (err) { fallo(res, err); }
});
app.patch('/api/admin/servicios-catalogo/:id', adminMiddleware, async (req, res) => {
  const { nombre, precio } = req.body;
  try {
    await pool.query('UPDATE servicios_catalogo SET nombre=COALESCE($1,nombre), precio=COALESCE($2,precio) WHERE id=$3', [nombre||null, precio!==undefined?parseFloat(precio):null, req.params.id]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});
app.delete('/api/admin/servicios-catalogo/:id', adminMiddleware, async (req, res) => {
  try {
    await pool.query('UPDATE servicios_catalogo SET activo=false WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// ===== PRESUPUESTOS =====
app.get('/api/presupuestos', authMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM presupuestos ORDER BY creado_en DESC');
    res.json({ ok: true, presupuestos: r.rows });
  } catch (err) { fallo(res, err); }
});
app.get('/api/presupuestos/:id/datos', authMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM presupuestos WHERE id=$1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'No encontrado' });
    res.json({ ok: true, presupuesto: r.rows[0] });
  } catch (err) { fallo(res, err); }
});
// El armado de presupuestos se retiró del portal (noviembre 2026). Los ya emitidos se conservan:
// se pueden consultar, descargar y verificar por QR. Para volver a habilitar la emisión,
// definir PRESUPUESTOS_HABILITADOS=true.
app.post('/api/presupuestos', authMiddleware, async (req, res) => {
  if (process.env.PRESUPUESTOS_HABILITADOS !== 'true') return res.status(410).json({ error: 'Los presupuestos ya no se emiten desde el portal.' });
  const { empresa, contacto, validez_dias, items, notas } = req.body;
  if (!empresa) return res.status(400).json({ error: 'Falta la empresa' });
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'Agregá al menos un ítem' });
  try {
    const itemsCalc = items.map(it => {
      const cantidad = parseFloat(it.cantidad) || 0;
      const precio_unitario = parseFloat(it.precio_unitario) || 0;
      return { concepto: (it.concepto||'').trim(), cantidad, precio_unitario, subtotal: +(cantidad*precio_unitario).toFixed(2) };
    });
    const total = +itemsCalc.reduce((acc, it) => acc + it.subtotal, 0).toFixed(2);

    const presupuesto = await conNumeroNuevo('PRES', 'presupuestos', (client, numero) => client.query(`INSERT INTO presupuestos
      (numero,empresa,contacto,validez_dias,items,subtotal,total,notas,creado_por)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [numero, empresa, contacto||'', parseInt(validez_dias)||15, JSON.stringify(itemsCalc), total, total, notas||'', req.usuario.nombre]).then(r => r.rows[0]));
    res.json({ ok: true, presupuesto });
  } catch (err) { fallo(res, err); }
});
app.patch('/api/presupuestos/:id/estado', authMiddleware, async (req, res) => {
  const { estado } = req.body;
  if (!['enviado','aprobado','rechazado'].includes(estado)) return res.status(400).json({ error: 'Estado inválido' });
  try {
    await pool.query('UPDATE presupuestos SET estado=$1 WHERE id=$2', [estado, req.params.id]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});
app.delete('/api/presupuestos/:id', adminMiddleware, async (req, res) => {
  try {
    await pool.query('DELETE FROM presupuestos WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// PDF del presupuesto (público, igual que los informes — para que se pueda mandar el link directo a la empresa)
app.get('/api/presupuestos/:id/pdf', authMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM presupuestos WHERE id=$1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'No encontrado' });
    const p = r.rows[0];
    const items = Array.isArray(p.items) ? p.items : JSON.parse(p.items || '[]');
    const fechaEmision = new Date(p.fecha).toLocaleDateString('es-AR', { year:'numeric', month:'long', day:'numeric', timeZone:'America/Argentina/Buenos_Aires' });
    const fechaVencimiento = new Date(new Date(p.fecha).getTime() + p.validez_dias*24*60*60*1000).toLocaleDateString('es-AR', { day:'2-digit', month:'2-digit', year:'numeric', timeZone:'America/Argentina/Buenos_Aires' });
    const fmtMoneda = n => '$ ' + Number(n).toLocaleString('es-AR', { minimumFractionDigits:2, maximumFractionDigits:2 });
    const qrVerificacion = await generarQRDataUrl(p.numero);

    const filasHtml = items.map(it => `<tr>
      <td>${it.concepto}</td>
      <td style="text-align:center;">${it.cantidad}</td>
      <td style="text-align:right;">${fmtMoneda(it.precio_unitario)}</td>
      <td style="text-align:right;">${fmtMoneda(it.subtotal)}</td>
    </tr>`).join('');

    const html = `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"/>
<title>Presupuesto ${p.numero}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:Arial,Helvetica,sans-serif;color:#1a1916;background:white;padding:38px 46px;font-size:12.5px;line-height:1.7;}
.header{display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:14px;border-bottom:2px solid #3a6ea8;margin-bottom:6px;}
.logo-img{height:40px;width:auto;object-fit:contain;}
.doc-ref{text-align:right;font-size:10.5px;color:#5a5750;line-height:1.7;}
.doc-numero{font-family:'DejaVu Sans Mono',monospace;font-size:12.5px;font-weight:600;color:#3a6ea8;}
.titulo-doc{margin:12px 0 4px;text-align:center;}
.titulo-doc h1{font-size:14px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:#1a1916;}
.titulo-doc .subtitulo{font-size:11px;color:#5a5750;text-transform:uppercase;letter-spacing:0.3px;margin-top:2px;}
.destinatario{background:#f4f7fb;border-left:3px solid #3a6ea8;padding:8px 12px;margin:10px 0 16px;font-size:11.5px;}
.destinatario strong{color:#2a5080;}
table.items{width:100%;border-collapse:collapse;margin:14px 0;}
table.items th{background:#3a6ea8;color:white;font-size:10.5px;text-transform:uppercase;letter-spacing:0.3px;padding:8px 10px;text-align:left;}
table.items th:nth-child(2),table.items th:nth-child(3),table.items th:nth-child(4){text-align:right;}
table.items th:nth-child(2){text-align:center;}
table.items td{padding:8px 10px;border-bottom:1px solid #e8e4de;font-size:12px;}
.total-row{display:flex;justify-content:flex-end;margin-top:10px;}
.total-box{background:#f4f7fb;border:1.5px solid #3a6ea8;border-radius:8px;padding:10px 20px;text-align:right;min-width:220px;}
.total-label{font-size:10.5px;color:#5a5750;text-transform:uppercase;letter-spacing:0.5px;}
.total-val{font-size:19px;font-weight:700;color:#3a6ea8;}
.validez-box{margin-top:16px;background:#fdf5e8;border:1px solid #e8c988;border-radius:8px;padding:10px 14px;font-size:11.5px;color:#8f5000;}
.notas{margin-top:14px;font-size:11.5px;color:#5a5750;white-space:pre-wrap;}
.firmas-row{display:flex;gap:30px;flex-wrap:wrap;margin-top:50px;padding-top:16px;border-top:1.5px solid #e8e4de;}
.firma-item{text-align:center;flex:1;min-width:160px;break-inside:avoid;page-break-inside:avoid;}
.firma-linea{width:160px;border-bottom:1.5px solid #1a1916;margin:0 auto 6px;height:28px;}
.firma-nombre{font-size:11.5px;font-weight:700;}
.wm{margin-top:20px;text-align:center;font-size:9px;color:#c8c4be;font-family:'DejaVu Sans Mono',monospace;border-top:1px solid #eee;padding-top:8px;}
@media print{body{padding:20px 28px;}table.items th{-webkit-print-color-adjust:exact;print-color-adjust:exact;}}
</style></head><body>

<div class="header">
  <div style="display:flex;align-items:center;gap:11px;">
    <img src="/logo.png" alt="MEDGRUP" class="logo-img"/>
    <div>
      <div style="font-size:17px;font-weight:700;color:#3a6ea8;letter-spacing:-0.3px;">MEDGRUP</div>
      <div style="font-size:9px;color:#c0365a;letter-spacing:1.2px;text-transform:uppercase;font-family:'DejaVu Sans Mono',monospace;">Servicio Médico Laboral Integral</div>
    </div>
  </div>
  <div style="display:flex;align-items:flex-start;gap:12px;">
    <div class="doc-ref">
      <div class="doc-numero">${p.numero}</div>
      <div>Tierra del Fuego, ${fechaEmision}</div>
    </div>
    ${qrVerificacion ? `<div style="text-align:center;flex-shrink:0;"><img src="${qrVerificacion}" alt="QR de verificación" style="width:56px;height:56px;"/><div style="font-size:6.5px;color:#9a9790;font-family:'DejaVu Sans Mono',monospace;margin-top:2px;">Verificar</div></div>` : ''}
  </div>
</div>

<div class="titulo-doc">
  <h1>Presupuesto de Servicios</h1>
  <div class="subtitulo">Medicina del Trabajo · Psiquiatría Forense</div>
</div>

<div class="destinatario">
  <strong>Para:</strong> ${p.empresa}${p.contacto ? ' — At.: '+p.contacto : ''}<br/>
  <strong>N° de presupuesto:</strong> ${p.numero}
</div>

<table class="items">
  <thead><tr><th>Concepto</th><th>Cant.</th><th>Precio unitario</th><th>Subtotal</th></tr></thead>
  <tbody>${filasHtml}</tbody>
</table>

<div class="total-row">
  <div class="total-box">
    <div class="total-label">Total</div>
    <div class="total-val">${fmtMoneda(p.total)}</div>
  </div>
</div>

<div class="validez-box">⏳ Presupuesto válido hasta el ${fechaVencimiento} (${p.validez_dias} días desde su emisión).</div>
${p.notas ? `<div class="notas">${p.notas}</div>` : ''}

<div class="firmas-row">
  <div class="firma-item"><div class="firma-linea"></div><div class="firma-nombre">MEDGRUP Servicio Médico</div></div>
</div>

<div class="wm">MEDGRUP Servicio Médico Laboral · Presupuesto · ${p.numero} · medgruplaboral.com.ar</div>
<script>window.onload=function(){window.print();}</script>
</body></html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) { fallo(res, err); }
});

// ===== CRUD EMPRESAS (solo admin) =====
app.get('/api/admin/empresas', adminMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT id,nombre,email,contacto,activo,creado_en FROM empresas_clientes ORDER BY nombre');
    res.json({ ok: true, empresas: r.rows });
  } catch (err) { fallo(res, err); }
});

app.post('/api/admin/empresas', adminMiddleware, async (req, res) => {
  const { nombre, email, password, contacto } = req.body;
  if (!nombre || !email || !password) return res.status(400).json({ error: 'Nombre, email y contraseña son obligatorios' });
  { const debil = claveDebil(password.trim()); if (debil) return res.status(400).json({ error: debil }); }
  try {
    const r = await pool.query(
      'INSERT INTO empresas_clientes (nombre,email,password_hash,contacto) VALUES ($1,$2,$3,$4) RETURNING id,nombre,email,contacto,creado_en',
      [nombre.trim(), email.trim().toLowerCase(), hashPassword(password.trim()), contacto||'']
    );
    res.json({ ok: true, empresa: r.rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Ya existe una empresa con ese nombre o email' });
    fallo(res, err);
  }
});

app.patch('/api/admin/empresas/:id', adminMiddleware, async (req, res) => {
  const { password, contacto, activo } = req.body;
  try {
    if (password) { const debil = claveDebil(password); if (debil) return res.status(400).json({ error: debil }); }
    if (password) await pool.query('UPDATE empresas_clientes SET password_hash=$1 WHERE id=$2', [hashPassword(password), req.params.id]);
    if (contacto !== undefined) await pool.query('UPDATE empresas_clientes SET contacto=$1 WHERE id=$2', [contacto, req.params.id]);
    if (activo !== undefined) await pool.query('UPDATE empresas_clientes SET activo=$1 WHERE id=$2', [activo, req.params.id]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

app.delete('/api/admin/empresas/:id', adminMiddleware, async (req, res) => {
  try {
    await pool.query('UPDATE empresas_clientes SET activo=false WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// ===== MÉDICOS =====
app.get('/api/medicos', authMiddleware, async (req, res) => {
  try { const r = await pool.query('SELECT * FROM medicos WHERE activo=true ORDER BY id'); res.json(r.rows); }
  catch (err) { fallo(res, err); }
});
// Un email que ya usa otra cuenta (un admin, u otra persona) no se pisa: antes, cargar un
// médico con el email del administrador le cambiaba la contraseña al administrador.
async function emailDeOtraCuenta(email, nombre) {
  const r = await pool.query('SELECT nombre, rol FROM usuarios WHERE LOWER(email)=LOWER($1)', [email]);
  if (!r.rows.length) return false;
  return r.rows[0].rol === 'admin' || r.rows[0].nombre !== nombre;
}

app.post('/api/medicos', adminMiddleware, async (req, res) => {
  const { nombre, matricula, especialidad, email, password, telefono } = req.body;
  if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
  try {
    const r = await pool.query('INSERT INTO medicos (nombre,matricula,especialidad,telefono) VALUES ($1,$2,$3,$4) RETURNING *', [nombre, matricula||'', especialidad||'Medicina Laboral', telefono||'']);
    // Si mandaron email + password, crear también el usuario para que el médico
    // pueda loguearse y firmar juntas médicas
    let accesoCreado = false;
    if (email && password) {
      if (await emailDeOtraCuenta(email.trim(), nombre)) {
        return res.json({ ok: true, medico: r.rows[0], accesoCreado: false,
          aviso: 'El médico quedó cargado, pero ese email ya es de otra cuenta: el acceso no se creó.' });
      }
      const hash = hashPassword(password);
      await pool.query(
        `INSERT INTO usuarios (nombre,email,password_hash,rol) VALUES ($1,$2,$3,'medico')
         ON CONFLICT (email) DO UPDATE SET nombre=$1, password_hash=$3`,
        [nombre, email.toLowerCase().trim(), hash]);
      accesoCreado = true;
    }
    res.json({ ok: true, medico: r.rows[0], accesoCreado });
  } catch (err) { fallo(res, err); }
});

// Contraseñas que estuvieron escritas en el código cuando el repositorio ya era público: si
// alguna cuenta todavía la usa, cualquiera que lea el repo puede entrar. Se avisa al admin
// (solo a él) en vez de probarlas desde afuera.
const CONTRASENAS_PUBLICADAS = ['medgrup2026', 'barboza2026', 'muroni2026'];
app.get('/api/admin/seguridad', adminMiddleware, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT email,password_hash FROM usuarios WHERE activo=true ORDER BY email`);
    const rep = await pool.query(
      `SELECT numero, COUNT(*)::int AS veces FROM dictamenes GROUP BY numero HAVING COUNT(*) > 1 ORDER BY numero`);
    res.json({ ok: true, cuentas_con_contrasena_publica: r.rows.filter(x=>CONTRASENAS_PUBLICADAS.some(p=>verifyPassword(p,x.password_hash,SESSION_SECRET))).map(x => x.email),
      falta_session_secret: !process.env.SESSION_SECRET,
      dictamenes_numero_repetido: rep.rows.map(x => x.numero) });
  } catch (err) { fallo(res, err); }
});

// Crear otro acceso de administrador (ej. una cuenta aparte para hacer demos, sin prestar la
// cuenta real). No crea fila en "medicos": un admin no es un médico, no tiene turnos propios.
app.post('/api/usuarios/admin', adminMiddleware, async (req, res) => {
  const { nombre, email, password } = req.body;
  if (!nombre || !email || !password) return res.status(400).json({ error: 'Nombre, email y contraseña son obligatorios' });
  { const debil = claveDebil(password); if (debil) return res.status(400).json({ error: debil }); }
  try {
    const hash = hashPassword(password);
    await pool.query(
      `INSERT INTO usuarios (nombre,email,password_hash,rol) VALUES ($1,$2,$3,'admin')
       ON CONFLICT (email) DO UPDATE SET nombre=$1, password_hash=$3, rol='admin'`,
      [nombre, email.toLowerCase().trim(), hash]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// ===== FIRMA EXPRESS PARA JUNTAS MÉDICAS =====

// Hash del contenido del dictamen al momento de firmar (integridad / trazabilidad)
function hashDictamen(d){
  const contenido = JSON.stringify({
    numero: d.numero, paciente: d.paciente, apellido_nombre: d.apellido_nombre,
    antecedentes: d.antecedentes, hallazgos: d.hallazgos, analisis: d.analisis,
    conclusion: d.conclusion, aptitud: d.aptitud, dias_reposo: d.dias_reposo,
    diagnostico_cie: d.diagnostico_cie, indicaciones: d.indicaciones,
    ...(d.informe_editado ? {informe_editado:d.informe_editado} : {})
  });
  return crypto.createHash('sha256').update(contenido).digest('hex');
}

// Dictámenes que el médico logueado tiene pendientes de firma:
// - está asignado al turno (turno_medicos)
// - NO es el autor del dictamen
// - todavía no firmó
app.get('/api/firmas/pendientes', authMiddleware, async (req, res) => {
  try {
    const nombre = req.usuario.nombre;
    const r = await pool.query(`
      SELECT d.id, d.numero, d.paciente, d.apellido_nombre, d.empresa, d.medico AS autor,
             d.conclusion, d.aptitud, d.dias_reposo, d.diagnostico_cie, d.creado_en,
             t.fecha, t.hora, t.tipo
      FROM dictamenes d
      JOIN turnos t ON d.turno_id = t.id
      JOIN turno_medicos tm ON tm.turno_id = t.id
      WHERE tm.medico_nombre = $1
        -- El autor normalmente firma al generar el informe, así que no se le vuelve a pedir.
        -- La excepción es que le hayan quitado la firma para rehacerla: ahí reaparece acá.
        AND (d.medico != $1 OR d.firma_doctor IS NULL)
        AND NOT EXISTS (SELECT 1 FROM firmas_dictamen f WHERE f.dictamen_id = d.id AND f.medico_nombre = $1)
      ORDER BY d.creado_en DESC`, [nombre]);
    res.json({ ok: true, pendientes: r.rows });
  } catch (err) { fallo(res, err); }
});

// ===== FIRMA GUARDADA DEL MÉDICO (se dibuja una sola vez y se reutiliza) =====
app.get('/api/medicos/mi-firma', authMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT firma_guardada FROM medicos WHERE nombre=$1 AND activo=true LIMIT 1', [req.usuario.nombre]);
    res.json({ ok: true, firma: r.rows[0]?.firma_guardada || null });
  } catch (err) { fallo(res, err); }
});
app.post('/api/medicos/mi-firma', authMiddleware, async (req, res) => {
  const { firma_base64 } = req.body;
  if (!firma_base64) return res.status(400).json({ error: 'Falta la firma' });
  try {
    const limpia = firma_base64.replace(/^data:image\/[a-z]+;base64,/, '');
    const r = await pool.query('UPDATE medicos SET firma_guardada=$1 WHERE nombre=$2 AND activo=true', [limpia, req.usuario.nombre]);
    if (!r.rowCount) return res.status(404).json({ error: 'No se encontró tu perfil en el equipo médico' });
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// ===== FIRMA DEL ACTA DE ASISTENCIA (un clic, usa la firma guardada) =====
app.get('/api/firmas-acta/pendientes', authMiddleware, async (req, res) => {
  try {
    const nombre = req.usuario.nombre;
    // Un acta aparece como pendiente si al médico le falta firmarla, o si —cuando la paciente
    // estuvo presente— todavía falta alguna firma que él puede tomar en el momento (la de ella
    // o la de otro profesional que estuvo ahí). Así el aviso del menú no se apaga a mitad de camino.
    const r = await pool.query(`
      SELECT t.id, t.paciente, t.fecha, t.hora, t.tipo, t.empresa, t.paciente_presencial,
             NOT EXISTS (SELECT 1 FROM firmas_acta fa WHERE fa.turno_id = t.id AND fa.medico_nombre = $1) AS falta_la_mia,
             (SELECT COUNT(*) FROM turno_medicos m2
                WHERE m2.turno_id = t.id
                  AND NOT EXISTS (SELECT 1 FROM firmas_acta f2 WHERE f2.turno_id = t.id AND f2.medico_nombre = m2.medico_nombre))
             + CASE WHEN t.paciente_presencial AND t.firma_paciente
                     AND NOT EXISTS (SELECT 1 FROM firmas_acta f3 WHERE f3.turno_id = t.id AND f3.es_paciente)
                    THEN 1 ELSE 0 END AS faltan
      FROM turnos t
      JOIN turno_medicos tm ON tm.turno_id = t.id
      WHERE tm.medico_nombre = $1 AND t.estado = 'completado'
        AND t.fecha >= $2
        AND (
          NOT EXISTS (SELECT 1 FROM firmas_acta fa WHERE fa.turno_id = t.id AND fa.medico_nombre = $1)
          OR (t.paciente_presencial AND t.firma_paciente AND NOT EXISTS (SELECT 1 FROM firmas_acta f4 WHERE f4.turno_id = t.id AND f4.es_paciente))
        )
      ORDER BY t.fecha DESC, t.hora DESC`, [nombre, FIRMA_ACTA_DESDE]);
    res.json({ ok: true, pendientes: r.rows });
  } catch (err) { fallo(res, err); }
});
app.post('/api/turnos/:id/firmar-acta', authMiddleware, async (req, res) => {
  try {
    const nombre = req.usuario.nombre;
    const asignado = await pool.query('SELECT 1 FROM turno_medicos WHERE turno_id=$1 AND medico_nombre=$2', [req.params.id, nombre]);
    if (!asignado.rows.length) return res.status(403).json({ error: 'No estás asignado a este turno' });

    const yaFirmo = await pool.query('SELECT 1 FROM firmas_acta WHERE turno_id=$1 AND medico_nombre=$2', [req.params.id, nombre]);
    if (yaFirmo.rows.length) return res.status(409).json({ error: 'Ya firmaste esta acta' });

    const perfil = await pool.query('SELECT matricula, especialidad, firma_guardada FROM medicos WHERE nombre=$1 AND activo=true LIMIT 1', [nombre]);
    if (!perfil.rows.length) return res.status(400).json({ error: 'No encontramos tu perfil de médico' });
    const { matricula, especialidad, firma_guardada } = perfil.rows[0];

    // Si manda una firma dibujada en el momento, se usa esa y de paso le queda guardada
    // en el perfil, así la próxima vez firma con un clic.
    const dibujada = req.body && req.body.firma_base64
      ? req.body.firma_base64.replace(/^data:image\/[a-z]+;base64,/, '')
      : null;
    const firmaFinal = dibujada || firma_guardada;
    if (!firmaFinal) return res.status(400).json({ error: 'Falta la firma' });

    await pool.query(`INSERT INTO firmas_acta (turno_id,medico_nombre,matricula,especialidad,firma_base64) VALUES ($1,$2,$3,$4,$5)`,
      [req.params.id, nombre, matricula||'', especialidad||'Medicina Laboral', firmaFinal]);
    if (dibujada && !firma_guardada) {
      await pool.query('UPDATE medicos SET firma_guardada=$1 WHERE nombre=$2', [dibujada, nombre]);
    }
    res.json({ ok: true, firma_guardada_ahora: !!(dibujada && !firma_guardada) });
  } catch (err) { fallo(res, err); }
});

// ===== GESTIÓN DE FIRMAS DEL INFORME (solo admin) =====
// Si un médico firmó mal, hay que poder retirarle la firma sin tocar el informe. El contenido
// vive en la tabla dictamenes y el PDF se arma en el momento, así que quitar una firma solo
// deja ese renglón en blanco hasta que la persona vuelva a firmar.
app.get('/api/dictamenes/:id/firmas', adminMiddleware, async (req, res) => {
  try {
    const dRes = await pool.query('SELECT id, numero, medico, turno_id, firma_doctor FROM dictamenes WHERE id=$1', [req.params.id]);
    if (!dRes.rows.length) return res.status(404).json({ error: 'Dictamen no encontrado' });
    const d = dRes.rows[0];
    const juntas = (await pool.query(
      'SELECT medico_nombre, especialidad, matricula, firmado_en FROM firmas_dictamen WHERE dictamen_id=$1 ORDER BY firmado_en ASC',
      [req.params.id])).rows;
    const medicosTurno = d.turno_id
      ? (await pool.query('SELECT medico_nombre FROM turno_medicos WHERE turno_id=$1 ORDER BY medico_nombre', [d.turno_id])).rows.map(x => x.medico_nombre)
      : [];

    const nombres = [...new Set([d.medico, ...medicosTurno, ...juntas.map(j => j.medico_nombre)])].filter(Boolean);
    const firmantes = nombres.map(n => {
      const junta = juntas.find(j => j.medico_nombre === n);
      const esAutor = n === d.medico;
      return {
        nombre: n,
        es_autor: esAutor,
        // El autor puede tener la firma en el propio dictamen o, si la rehízo, como firma de junta
        firmo: !!(junta || (esAutor && d.firma_doctor)),
        origen: junta ? 'junta' : (esAutor && d.firma_doctor ? 'autor' : null),
        firmado_en: junta ? junta.firmado_en : null,
        especialidad: junta?.especialidad || '',
        matricula: junta?.matricula || ''
      };
    });
    res.json({ ok: true, numero: d.numero, autor: d.medico, firmantes });
  } catch (err) { fallo(res, err); }
});

app.delete('/api/dictamenes/:id/firmas/:nombre', adminMiddleware, async (req, res) => {
  try {
    const dRes = await pool.query('SELECT medico FROM dictamenes WHERE id=$1', [req.params.id]);
    if (!dRes.rows.length) return res.status(404).json({ error: 'Dictamen no encontrado' });
    const nombre = req.params.nombre;

    // Una misma persona puede tener la firma en los dos lugares: se limpian ambos
    const borradasJunta = await pool.query('DELETE FROM firmas_dictamen WHERE dictamen_id=$1 AND medico_nombre=$2', [req.params.id, nombre]);
    let borradaAutor = 0;
    if (nombre === dRes.rows[0].medico) {
      const r = await pool.query('UPDATE dictamenes SET firma_doctor=NULL WHERE id=$1 AND firma_doctor IS NOT NULL', [req.params.id]);
      borradaAutor = r.rowCount;
    }
    if (!borradasJunta.rowCount && !borradaAutor) {
      return res.status(404).json({ error: 'Esa persona no tiene firma en este informe' });
    }
    res.json({ ok: true, nombre });
  } catch (err) { fallo(res, err); }
});

// ===== GESTIÓN DE FIRMAS DEL ACTA (solo admin) =====
// Sirve para corregir un acta ya emitida: quitar una firma equivocada para que esa persona
// vuelva a firmar, o sacarle a la paciente el renglón de firma cuando el acta la suscriben
// únicamente los profesionales.
app.get('/api/turnos/:id/firmas-acta', adminMiddleware, async (req, res) => {
  try {
    const t = await pool.query('SELECT paciente, paciente_presencial, firma_paciente FROM turnos WHERE id=$1', [req.params.id]);
    if (!t.rows.length) return res.status(404).json({ error: 'Turno no encontrado' });
    const medicos = (await pool.query('SELECT medico_nombre FROM turno_medicos WHERE turno_id=$1 ORDER BY medico_nombre', [req.params.id])).rows.map(x => x.medico_nombre);
    const firmas = (await pool.query(
      'SELECT medico_nombre, especialidad, matricula, es_paciente, capturada_por, firmado_en FROM firmas_acta WHERE turno_id=$1 ORDER BY firmado_en ASC',
      [req.params.id])).rows;
    res.json({
      ok: true,
      paciente: t.rows[0].paciente,
      paciente_presencial: t.rows[0].paciente_presencial,
      firma_paciente: t.rows[0].firma_paciente !== false,
      medicos,
      firmas
    });
  } catch (err) { fallo(res, err); }
});

// Aplica al acta la firma que el médico ya usó en el informe de este mismo turno (o, si no
// firmó el informe, la que tiene guardada en su perfil). Queda asentado en capturada_por que
// la registró el admin, no el médico en ese momento.
app.post('/api/turnos/:id/firmas-acta/importar', adminMiddleware, async (req, res) => {
  try {
    const { nombre } = req.body;
    if (!nombre) return res.status(400).json({ error: 'Falta el nombre del médico' });

    const asignado = await pool.query('SELECT 1 FROM turno_medicos WHERE turno_id=$1 AND medico_nombre=$2', [req.params.id, nombre]);
    if (!asignado.rows.length) return res.status(400).json({ error: 'Ese médico no está asignado a este turno' });

    const yaFirmo = await pool.query('SELECT 1 FROM firmas_acta WHERE turno_id=$1 AND medico_nombre=$2', [req.params.id, nombre]);
    if (yaFirmo.rows.length) return res.status(409).json({ error: `${nombre} ya firmó esta acta` });

    // 1) La firma que dejó en el informe de este turno
    let firma = null, origen = null;
    const junta = await pool.query(
      `SELECT f.firma_base64 FROM firmas_dictamen f
       JOIN dictamenes d ON d.id = f.dictamen_id
       WHERE d.turno_id=$1 AND f.medico_nombre=$2 ORDER BY f.firmado_en DESC LIMIT 1`,
      [req.params.id, nombre]);
    if (junta.rows.length) { firma = junta.rows[0].firma_base64; origen = 'informe'; }
    if (!firma) {
      const autor = await pool.query(
        'SELECT firma_doctor FROM dictamenes WHERE turno_id=$1 AND medico=$2 AND firma_doctor IS NOT NULL ORDER BY creado_en DESC LIMIT 1',
        [req.params.id, nombre]);
      if (autor.rows.length) { firma = autor.rows[0].firma_doctor; origen = 'informe'; }
    }
    // 2) Si no firmó el informe, la que tiene guardada en su perfil
    const perfil = await pool.query('SELECT matricula, especialidad, firma_guardada FROM medicos WHERE nombre=$1 AND activo=true LIMIT 1', [nombre]);
    if (!firma && perfil.rows[0]?.firma_guardada) { firma = perfil.rows[0].firma_guardada; origen = 'perfil'; }
    if (!firma) return res.status(404).json({ error: `${nombre} no tiene ninguna firma registrada para copiar` });

    await pool.query(
      `INSERT INTO firmas_acta (turno_id,medico_nombre,matricula,especialidad,firma_base64,es_paciente,capturada_por)
       VALUES ($1,$2,$3,$4,$5,false,$6)`,
      [req.params.id, nombre, perfil.rows[0]?.matricula || '', perfil.rows[0]?.especialidad || '', firma, req.usuario.nombre]);
    res.json({ ok: true, nombre, origen });
  } catch (err) { fallo(res, err); }
});

app.delete('/api/turnos/:id/firmas-acta/:nombre', adminMiddleware, async (req, res) => {
  try {
    const r = await pool.query('DELETE FROM firmas_acta WHERE turno_id=$1 AND medico_nombre=$2 RETURNING medico_nombre',
      [req.params.id, req.params.nombre]);
    if (!r.rows.length) return res.status(404).json({ error: 'Esa firma no existe en el acta' });
    res.json({ ok: true, nombre: r.rows[0].medico_nombre });
  } catch (err) { fallo(res, err); }
});

app.patch('/api/turnos/:id/firma-paciente', adminMiddleware, async (req, res) => {
  try {
    const pide = !!req.body.firma_paciente;
    const chk = await pool.query('SELECT paciente FROM turnos WHERE id=$1', [req.params.id]);
    if (!chk.rows.length) return res.status(404).json({ error: 'Turno no encontrado' });
    await pool.query('UPDATE turnos SET firma_paciente=$1 WHERE id=$2', [pide, req.params.id]);
    // Si se deja de pedir la firma de la paciente, se retira la que hubiera quedado registrada
    if (!pide) await pool.query('DELETE FROM firmas_acta WHERE turno_id=$1 AND es_paciente=true', [req.params.id]);
    res.json({ ok: true, firma_paciente: pide });
  } catch (err) { fallo(res, err); }
});

// ===== FIRMA PRESENCIAL EN CADENA =====
// Cuando varios firmantes (médicos y/o la paciente) están físicamente presentes con un solo
// dispositivo logueado, esto permite capturar sus firmas una por una, bien identificadas, sin
// que cada uno necesite su propia cuenta.
async function puedeGestionarFirmasDelTurno(turnoId, usuario) {
  if (usuario.rol === 'admin') return true;
  const r = await pool.query('SELECT 1 FROM turno_medicos WHERE turno_id=$1 AND medico_nombre=$2', [turnoId, usuario.nombre]);
  return r.rows.length > 0;
}

app.get('/api/turnos/:id/firmantes-pendientes', authMiddleware, async (req, res) => {
  try {
    if (!(await puedeGestionarFirmasDelTurno(req.params.id, req.usuario))) {
      return res.status(403).json({ error: 'No estás asignado a este turno' });
    }
    const t = await pool.query('SELECT paciente, paciente_presencial, firma_paciente FROM turnos WHERE id=$1', [req.params.id]);
    if (!t.rows.length) return res.status(404).json({ error: 'Turno no encontrado' });

    const medicosTurno = (await pool.query('SELECT medico_nombre FROM turno_medicos WHERE turno_id=$1', [req.params.id])).rows.map(x => x.medico_nombre);
    const firmas = (await pool.query('SELECT medico_nombre, es_paciente FROM firmas_acta WHERE turno_id=$1', [req.params.id])).rows;
    const yaFirmoMedico = nombre => firmas.some(f => !f.es_paciente && f.medico_nombre === nombre);
    const yaFirmoPaciente = firmas.some(f => f.es_paciente);

    // Orden: primero quien está pidiendo la lista (si le falta firmar), después el resto de médicos, al final la paciente
    const pendientes = [];
    const propio = medicosTurno.find(n => n === req.usuario.nombre);
    if (propio && !yaFirmoMedico(propio)) pendientes.push({ nombre: propio, es_paciente: false });
    medicosTurno.filter(n => n !== req.usuario.nombre && !yaFirmoMedico(n)).forEach(n => pendientes.push({ nombre: n, es_paciente: false }));
    if (t.rows[0].paciente_presencial && t.rows[0].firma_paciente !== false && !yaFirmoPaciente) pendientes.push({ nombre: t.rows[0].paciente, es_paciente: true });

    res.json({ ok: true, pendientes });
  } catch (err) { fallo(res, err); }
});

app.post('/api/turnos/:id/firmar-acta-presencial', authMiddleware, async (req, res) => {
  try {
    if (!(await puedeGestionarFirmasDelTurno(req.params.id, req.usuario))) {
      return res.status(403).json({ error: 'No estás asignado a este turno' });
    }
    const { nombre_firmante, es_paciente, firma_base64 } = req.body;
    if (!firma_base64) return res.status(400).json({ error: 'Falta la firma' });

    const t = await pool.query('SELECT paciente, paciente_presencial, firma_paciente FROM turnos WHERE id=$1', [req.params.id]);
    if (!t.rows.length) return res.status(404).json({ error: 'Turno no encontrado' });

    let nombreFinal, matricula = '', especialidad = '';
    if (es_paciente) {
      if (!t.rows[0].paciente_presencial) return res.status(400).json({ error: 'Este turno no tiene a la paciente marcada como presencial' });
      if (t.rows[0].firma_paciente === false) return res.status(400).json({ error: 'Esta acta la firman únicamente los profesionales' });
      nombreFinal = t.rows[0].paciente; // se usa el nombre real de la BD, no lo que mande el cliente
    } else {
      const asignado = await pool.query('SELECT 1 FROM turno_medicos WHERE turno_id=$1 AND medico_nombre=$2', [req.params.id, nombre_firmante]);
      if (!asignado.rows.length) return res.status(400).json({ error: 'Ese médico no está asignado a este turno' });
      nombreFinal = nombre_firmante;
      const perfil = await pool.query('SELECT matricula, especialidad FROM medicos WHERE nombre=$1 AND activo=true LIMIT 1', [nombreFinal]);
      matricula = perfil.rows[0]?.matricula || '';
      especialidad = perfil.rows[0]?.especialidad || '';
    }

    const yaFirmo = await pool.query('SELECT 1 FROM firmas_acta WHERE turno_id=$1 AND medico_nombre=$2', [req.params.id, nombreFinal]);
    if (yaFirmo.rows.length) return res.status(409).json({ error: `${nombreFinal} ya firmó esta acta` });

    const limpia = firma_base64.replace(/^data:image\/[a-z]+;base64,/, '');
    await pool.query(`INSERT INTO firmas_acta (turno_id,medico_nombre,matricula,especialidad,firma_base64,es_paciente,capturada_por) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [req.params.id, nombreFinal, matricula, especialidad, limpia, !!es_paciente, req.usuario.nombre]);
    res.json({ ok: true, nombre: nombreFinal });
  } catch (err) { fallo(res, err); }
});

// Firmar un dictamen (junta médica)
app.post('/api/dictamenes/:id/firmar', authMiddleware, async (req, res) => {
  try {
    const nombre = req.usuario.nombre;
    const { firma } = req.body;
    if (!firma) return res.status(400).json({ error: 'Falta la firma' });

    const dRes = await pool.query('SELECT * FROM dictamenes WHERE id=$1', [req.params.id]);
    if (!dRes.rows.length) return res.status(404).json({ error: 'Dictamen no encontrado' });
    const d = dRes.rows[0];

    // Verificar que el médico esté asignado al turno de este dictamen
    const asignado = await pool.query(
      'SELECT 1 FROM turno_medicos WHERE turno_id=$1 AND medico_nombre=$2', [d.turno_id, nombre]);
    if (!asignado.rows.length) return res.status(403).json({ error: 'No estás asignado a este turno' });

    // Evitar doble firma
    const yaFirmo = await pool.query(
      'SELECT 1 FROM firmas_dictamen WHERE dictamen_id=$1 AND medico_nombre=$2', [req.params.id, nombre]);
    if (yaFirmo.rows.length) return res.status(409).json({ error: 'Ya firmaste este dictamen' });

    // Tomar matrícula y especialidad del perfil del médico
    const perfil = await pool.query(
      'SELECT matricula, especialidad FROM medicos WHERE nombre=$1 AND activo=true LIMIT 1', [nombre]);
    const matricula = perfil.rows[0]?.matricula || '';
    const especialidad = perfil.rows[0]?.especialidad || '';

    const ip = clientIp(req);

    await pool.query(`INSERT INTO firmas_dictamen
      (dictamen_id, medico_nombre, matricula, especialidad, firma_base64, hash_contenido, ip)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [req.params.id, nombre, matricula, especialidad, firma, hashDictamen(d), ip]);

    // ¿Cuántas firmas faltan? (médicos del turno excepto el autor)
    const faltan = await pool.query(`
      SELECT tm.medico_nombre FROM turno_medicos tm
      WHERE tm.turno_id = $1 AND tm.medico_nombre != $2
        AND NOT EXISTS (SELECT 1 FROM firmas_dictamen f WHERE f.dictamen_id = $3 AND f.medico_nombre = tm.medico_nombre)`,
      [d.turno_id, d.medico, req.params.id]);

    res.json({ ok: true, firmasFaltantes: faltan.rows.map(x=>x.medico_nombre) });
  } catch (err) { fallo(res, err); }
});
app.delete('/api/medicos/:id', adminMiddleware, async (req, res) => {
  try { await pool.query('UPDATE medicos SET activo=false WHERE id=$1', [req.params.id]); res.json({ ok: true }); }
  catch (err) { fallo(res, err); }
});
// Editar médico (nombre, matrícula, especialidad)
// El nombre del médico funciona como clave: identifica su login, su asignación a turnos, su
// link de videollamada y cada una de sus firmas. Cambiarlo en un solo lado lo deja sin turnos
// y con las firmas huérfanas, así que siempre se arrastra a todas las tablas de una vez.
async function migrarNombreMedico(client, nombreViejo, nombreNuevo) {
  await client.query('UPDATE usuarios        SET nombre=$1        WHERE nombre=$2', [nombreNuevo, nombreViejo]);
  await client.query('UPDATE turno_medicos   SET medico_nombre=$1 WHERE medico_nombre=$2', [nombreNuevo, nombreViejo]);
  await client.query('UPDATE firmas_acta     SET medico_nombre=$1 WHERE medico_nombre=$2', [nombreNuevo, nombreViejo]);
  await client.query('UPDATE firmas_acta     SET capturada_por=$1 WHERE capturada_por=$2', [nombreNuevo, nombreViejo]);
  await client.query('UPDATE firmas_dictamen SET medico_nombre=$1 WHERE medico_nombre=$2', [nombreNuevo, nombreViejo]);
  await client.query('UPDATE dictamenes      SET medico=$1        WHERE medico=$2', [nombreNuevo, nombreViejo]);
  await client.query('UPDATE turnos          SET medico_tratante=$1 WHERE medico_tratante=$2', [nombreNuevo, nombreViejo]);

  // links_medicos es un JSONB [{nombre, link}]: se reescribe en JS para no depender de
  // funciones de JSON del motor, y solo se guardan los turnos que realmente lo tenían.
  const conLinks = await client.query('SELECT id, links_medicos FROM turnos WHERE links_medicos IS NOT NULL');
  for (const fila of conLinks.rows) {
    const links = Array.isArray(fila.links_medicos) ? fila.links_medicos
      : (typeof fila.links_medicos === 'string' ? JSON.parse(fila.links_medicos || '[]') : []);
    if (!links.some(l => l && l.nombre === nombreViejo)) continue;
    const actualizados = links.map(l => l && l.nombre === nombreViejo ? { ...l, nombre: nombreNuevo } : l);
    await client.query('UPDATE turnos SET links_medicos=$1 WHERE id=$2', [JSON.stringify(actualizados), fila.id]);
  }
  // Las sesiones abiertas guardan el nombre viejo: se actualizan para no dejarlo sin turnos
  await sessionStore.renameStaff(nombreViejo,nombreNuevo);
}

// Compara nombres ignorando título, acentos, puntuación y mayúsculas, para detectar que
// "Scarello Luciano" y "Dr. Scarello Luciano" son la misma persona.
function claveNombre(n) {
  return String(n || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\b(dr|dra|lic|prof|med)\b\.?/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Nombres con los que quedaron guardados turnos, firmas o el login de este médico y que ya no
// coinciden con el de su perfil. Pasa cuando lo renombraron antes de que el cambio se arrastrara.
// Lo mismo pero para todo el equipo, así el aviso se ve en la lista de médicos sin tener
// que entrar a editar uno por uno.
app.get('/api/medicos-nombres-desincronizados', adminMiddleware, async (req, res) => {
  try {
    const medicos = (await pool.query('SELECT id, nombre FROM medicos WHERE activo=true')).rows;
    const usados = (await pool.query(`
      SELECT medico_nombre AS n FROM turno_medicos
      UNION SELECT medico_nombre FROM firmas_acta
      UNION SELECT medico_nombre FROM firmas_dictamen
      UNION SELECT medico FROM dictamenes
      UNION SELECT nombre FROM usuarios`)).rows.map(r => r.n).filter(Boolean);
    const nombresDeMedicos = medicos.map(m => m.nombre);

    const desincronizados = medicos.map(m => {
      const clave = claveNombre(m.nombre);
      const alternativos = [...new Set(usados)].filter(n =>
        n !== m.nombre && claveNombre(n) === clave && !nombresDeMedicos.includes(n));
      return { id: m.id, nombre: m.nombre, alternativos };
    }).filter(x => x.alternativos.length);

    res.json({ ok: true, desincronizados });
  } catch (err) { fallo(res, err); }
});

app.get('/api/medicos/:id/nombres-alternativos', adminMiddleware, async (req, res) => {
  try {
    const m = await pool.query('SELECT nombre FROM medicos WHERE id=$1', [req.params.id]);
    if (!m.rows.length) return res.status(404).json({ error: 'Médico no encontrado' });
    const actual = m.rows[0].nombre;
    const clave = claveNombre(actual);

    const usados = (await pool.query(`
      SELECT medico_nombre AS n FROM turno_medicos
      UNION SELECT medico_nombre FROM firmas_acta
      UNION SELECT medico_nombre FROM firmas_dictamen
      UNION SELECT medico FROM dictamenes
      UNION SELECT nombre FROM usuarios`)).rows.map(r => r.n).filter(Boolean);

    // Solo los que son la misma persona escrita distinto, y que no pertenezcan a otro médico
    const otrosMedicos = (await pool.query('SELECT nombre FROM medicos WHERE id!=$1', [req.params.id])).rows.map(r => r.nombre);
    const alternativos = [...new Set(usados)].filter(n =>
      n !== actual && claveNombre(n) === clave && !otrosMedicos.includes(n));

    res.json({ ok: true, nombre: actual, alternativos });
  } catch (err) { fallo(res, err); }
});

// Unifica los registros históricos que quedaron con el nombre viejo
app.post('/api/medicos/:id/unificar-nombre', adminMiddleware, async (req, res) => {
  const { nombre_anterior } = req.body;
  if (!nombre_anterior) return res.status(400).json({ error: 'Falta el nombre anterior' });
  const client = await pool.connect();
  try {
    const m = await client.query('SELECT nombre FROM medicos WHERE id=$1', [req.params.id]);
    if (!m.rows.length) return res.status(404).json({ error: 'Médico no encontrado' });
    const actual = m.rows[0].nombre;
    if (nombre_anterior === actual) return res.status(400).json({ error: 'Ese ya es el nombre del médico' });
    if (claveNombre(nombre_anterior) !== claveNombre(actual)) {
      return res.status(400).json({ error: 'Ese nombre corresponde a otra persona: solo se unifican variantes del mismo nombre' });
    }
    await client.query('BEGIN');
    await migrarNombreMedico(client, nombre_anterior, actual);
    await client.query('COMMIT');
    res.json({ ok: true, de: nombre_anterior, a: actual });
  } catch (err) {
    await client.query('ROLLBACK').catch(()=>{});
    fallo(res, err);
  } finally { client.release(); }
});

app.patch('/api/medicos/:id', adminMiddleware, async (req, res) => {
  const { nombre, matricula, especialidad, telefono } = req.body;
  const client = await pool.connect();
  try {
    const actual = await client.query('SELECT nombre FROM medicos WHERE id=$1', [req.params.id]);
    if (!actual.rows.length) return res.status(404).json({ error: 'Médico no encontrado' });
    const nombreViejo = actual.rows[0].nombre;
    const nombreNuevo = (nombre || '').trim();
    const renombra = !!nombreNuevo && nombreNuevo !== nombreViejo;

    // El nombre del médico se usa como clave en el login, en la asignación a turnos, en los
    // links de videollamada y en todas sus firmas. Si se cambia, hay que arrastrarlo a todos
    // lados en la misma transacción o el médico pierde sus turnos y sus firmas quedan sueltas.
    await client.query('BEGIN');
    await client.query(`UPDATE medicos SET
      nombre=COALESCE($1,nombre), matricula=COALESCE($2,matricula), especialidad=COALESCE($3,especialidad), telefono=COALESCE($4,telefono)
      WHERE id=$5`, [nombreNuevo || null, matricula||null, especialidad||null, telefono!==undefined?telefono:null, req.params.id]);

    if (renombra) await migrarNombreMedico(client, nombreViejo, nombreNuevo);
    await client.query('COMMIT');
    res.json({ ok: true, renombrado: renombra });
  } catch (err) {
    await client.query('ROLLBACK').catch(()=>{});
    fallo(res, err);
  } finally { client.release(); }
});

// Dar de alta o restablecer el acceso a la app de un médico ya cargado (login para firmar juntas)
app.post('/api/medicos/:id/acceso', adminMiddleware, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Faltan email y contraseña' });
  { const debil = claveDebil(password); if (debil) return res.status(400).json({ error: debil }); }
  try {
    const m = await pool.query('SELECT nombre FROM medicos WHERE id=$1', [req.params.id]);
    if (!m.rows.length) return res.status(404).json({ error: 'Médico no encontrado' });
    if (await emailDeOtraCuenta(email.trim(), m.rows[0].nombre)) {
      return res.status(409).json({ error: 'Ese email ya es de otra cuenta. Usá otro email para este médico.' });
    }
    await pool.query(
      `INSERT INTO usuarios (nombre,email,password_hash,rol) VALUES ($1,$2,$3,'medico')
       ON CONFLICT (email) DO UPDATE SET nombre=$1, password_hash=$3`,
      [m.rows[0].nombre, email.toLowerCase().trim(), hashPassword(password)]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});


// ===== TURNOS =====
app.get('/api/turnos', authMiddleware, async (req, res) => {
  try {
    // El admin ve toda la agenda; cada médico ve únicamente los turnos en los que está
    // asignado. El array de médicos sigue trayendo a todos los del turno (para saber con
    // quién comparte la junta), por eso el filtro va como EXISTS y no sobre el JOIN.
    const esAdmin = req.usuario.rol === 'admin';
    const r = await pool.query(`
      SELECT t.*, COALESCE(array_agg(tm.medico_nombre) FILTER (WHERE tm.medico_nombre IS NOT NULL),'{}') as medicos,
        (SELECT COUNT(*) FROM informes_ausentismo i WHERE i.turno_id = t.id) AS informes_extra,
        (SELECT CASE WHEN COUNT(DISTINCT dni)=1 THEN MIN(dni) END
         FROM (
           SELECT regexp_replace(c.trabajador_dni, '[^0-9]', '', 'g') AS dni
           FROM casos_ausentismo c WHERE c.turno_id=t.id
           UNION ALL
           SELECT regexp_replace(s.paciente_dni, '[^0-9]', '', 'g') AS dni
           FROM seguimiento_vinculos v JOIN seguimientos s ON s.id=v.seguimiento_id
           LEFT JOIN casos_ausentismo c ON c.id=v.caso_id
           WHERE v.turno_id=t.id OR c.turno_id=t.id
         ) documentos WHERE dni <> '') AS dni_filiatorio,
        (t.estado='completado' AND (t.tipo ~* 'control\\s+de\\s+(ausentismo|licencia)' OR EXISTS (SELECT 1 FROM casos_ausentismo ca WHERE ca.turno_id=t.id))
          AND NOT COALESCE(t.paciente_presencial,false)
          AND EXISTS (SELECT 1 FROM eventos_turno et WHERE et.turno_id=t.id AND et.tipo IN ('fin_consulta','cierre_inasistencia'))
          AND NOT EXISTS (SELECT 1 FROM eventos_turno et WHERE et.turno_id=t.id AND et.tipo='union_paciente')) AS inasistencia
      FROM turnos t LEFT JOIN turno_medicos tm ON t.id=tm.turno_id
      ${esAdmin ? '' : 'WHERE EXISTS (SELECT 1 FROM turno_medicos a WHERE a.turno_id=t.id AND a.medico_nombre=$1)'}
      GROUP BY t.id ORDER BY t.fecha ASC, t.hora ASC
    `, esAdmin ? [] : [req.usuario.nombre]);
    res.json(r.rows);
  } catch (err) { fallo(res, err); }
});
// Si el turno viene de un caso de ausentismo, el caso acompaña al turno solo. Siempre avanza,
// nunca retrocede, y no toca los casos ya resueltos o cancelados.
async function avanzarCasoDelTurno(turnoId, estado) {
  if (!turnoId) return;
  try {
    if (estado === 'en-curso') {
      // La hora real del control queda sellada la primera vez que arranca, se haya disparado
      // desde el botón de control inmediato o desde la agenda. Después no se vuelve a tocar:
      // si la consulta se reanuda, el control no empezó de nuevo.
      await pool.query(`UPDATE casos_ausentismo
        SET estado='en-curso', control_iniciado_en = COALESCE(control_iniciado_en, NOW())
        WHERE turno_id=$1 AND estado IN ('asignado','programado')`, [turnoId]);
    } else if (estado === 'resuelto') {
      await pool.query(`UPDATE casos_ausentismo SET estado='resuelto', resuelto_en=NOW()
        WHERE turno_id=$1 AND estado IN ('asignado','programado','en-curso')`, [turnoId]);
    }
  } catch (err) { console.error('No se pudo avanzar el caso de ausentismo:', err.message); }
}

app.patch('/api/turnos/:id/estado', authMiddleware, async (req, res) => {
  try {
    await pool.query('UPDATE turnos SET estado=$1 WHERE id=$2', [req.body.estado, req.params.id]);
    if (req.body.estado === 'en-curso') await avanzarCasoDelTurno(req.params.id, 'en-curso');
    res.json({ ok: true });
  }
  catch (err) { fallo(res, err); }
});

// ===== EDITAR TURNO (solo admin) =====
// Actualiza paciente, fecha, hora, tipo, empresa, motivo y la lista de médicos.
// La sala Daily y los links NO se tocan (se mantienen exactamente iguales).
app.patch('/api/turnos/:id', adminMiddleware, async (req, res) => {
  const { paciente, fecha, hora, tipo, empresa, motivo, medicos, diagnostico_previo, dias_reposo_previo, medico_tratante, telefono } = req.body;
  try {
    const chk = await pool.query('SELECT id FROM turnos WHERE id=$1', [req.params.id]);
    if (!chk.rows.length) return res.status(404).json({ error: 'Turno no encontrado' });

    await pool.query(`UPDATE turnos SET
      paciente = COALESCE($1, paciente),
      fecha    = COALESCE($2, fecha),
      hora     = COALESCE($3, hora),
      tipo     = COALESCE($4, tipo),
      empresa  = COALESCE($5, empresa),
      motivo   = COALESCE($6, motivo),
      diagnostico_previo = COALESCE($7, diagnostico_previo),
      dias_reposo_previo = COALESCE($8, dias_reposo_previo),
      medico_tratante    = COALESCE($9, medico_tratante),
      telefono           = COALESCE($10, telefono)
      WHERE id=$11`,
      [paciente || null, fecha || null, hora || null, tipo || null, empresa || null, motivo || null,
       diagnostico_previo !== undefined ? diagnostico_previo : null,
       dias_reposo_previo !== undefined ? (parseInt(dias_reposo_previo)||0) : null,
       medico_tratante !== undefined ? medico_tratante : null,
       telefono !== undefined ? telefono : null,
       req.params.id]);

    // Si vinieron médicos en el body, reemplazar la lista completa
    if (Array.isArray(medicos)) {
      await pool.query('DELETE FROM turno_medicos WHERE turno_id=$1', [req.params.id]);
      for (const m of medicos) {
        await pool.query(
          'INSERT INTO turno_medicos (turno_id,medico_nombre) VALUES ($1,$2) ON CONFLICT DO NOTHING',
          [req.params.id, m]
        );
      }
    }

    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// ===== ELIMINAR TURNO (solo admin) =====
// Todo lo que cuelga del turno se va con él: eventos, informes, firmas y médicos asignados.
// El orden importa porque las firmas apuntan al informe y el informe al turno.
// La sala Daily se deja intacta (expira sola por su exp property).
async function borrarTurnoEnCascada(turnoId) {
  await pool.query(
    'DELETE FROM firmas_dictamen WHERE dictamen_id IN (SELECT id FROM dictamenes WHERE turno_id=$1)', [turnoId]);
  await pool.query('DELETE FROM firmas_acta   WHERE turno_id=$1', [turnoId]);
  await pool.query('DELETE FROM eventos_turno WHERE turno_id=$1', [turnoId]);
  await pool.query('DELETE FROM dictamenes    WHERE turno_id=$1', [turnoId]);
  await pool.query('DELETE FROM turno_medicos WHERE turno_id=$1', [turnoId]);
  await pool.query('DELETE FROM turnos        WHERE id=$1',       [turnoId]);
}

app.delete('/api/turnos/:id', adminMiddleware, async (req, res) => {
  try {
    const chk = await pool.query('SELECT paciente FROM turnos WHERE id=$1', [req.params.id]);
    if (!chk.rows.length) return res.status(404).json({ error: 'Turno no encontrado' });

    // El caso de ausentismo no se borra con el turno: es un pedido de la empresa y sigue
    // existiendo. Se le suelta la entrevista y vuelve a quedar pendiente de coordinar.
    const caso = await pool.query(
      `UPDATE casos_ausentismo
          SET turno_id = NULL,
              estado = CASE WHEN estado IN ('resuelto','cancelado') THEN estado
                            WHEN profesional_id IS NOT NULL THEN 'asignado'
                            ELSE 'nuevo' END
        WHERE turno_id = $1
        RETURNING id, trabajador_nombre, estado`, [req.params.id]);

    await borrarTurnoEnCascada(req.params.id);

    res.json({ ok: true, paciente: chk.rows[0].paciente,
      caso_desenganchado: caso.rows[0] || null });
  } catch (err) { fallo(res, err); }
});

// ===== CREAR SALA =====
// Un token de reunión real (no un query param suelto) es lo único que hace que Daily complete
// user_name y owner en el webhook — de eso depende que el acta reconozca médico vs. paciente.
async function crearMeetingToken(roomName, userName, isOwner, rol = isOwner ? 'medico' : 'paciente') {
  const resp = await fetch('https://api.daily.co/v1/meeting-tokens', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${DAILY_API_KEY}` },
    body: JSON.stringify({ properties: { room_name: roomName, user_name: userName, is_owner: isOwner, user_id: rol + ':' + crypto.randomBytes(12).toString('hex') } })
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || 'No se pudo crear el token de acceso');
  return data.token;
}

// Crea la sala de Daily, los links con token a nombre de cada uno y el turno.
// Lo usan tanto el alta de turnos como el módulo de ausentismo al programar la entrevista.
async function crearTurnoConVideollamada({ paciente, medicos: ml, tipo, fecha, hora, empresa, motivo,
  diagnostico_previo, dias_reposo_previo, medico_tratante, telefono, paciente_presencial }) {
  const nombreSala = `medgrup-${Date.now()}`;
  const resp = await fetch('https://api.daily.co/v1/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${DAILY_API_KEY}` },
    body: JSON.stringify({
      name: nombreSala,
      properties: {
        enable_recording: 'cloud',
        enable_chat: true,
        exp: Math.floor(Date.now()/1000)+(60*60*24*30),
        max_participants: 10,
        enable_prejoin_ui: false, // salta la pantalla que pide el nombre
        lang: 'es' // interfaz de la videollamada (botones, chat, config) en español
      }
    })
  });
  const sala = await resp.json();
  if (!resp.ok) { const e = new Error('No se pudo crear la sala de videollamada'); e.detalle = sala; throw e; }

  // Cada médico obtiene un link con un token real de moderador (owner) a su nombre
  const linksMedicos = await Promise.all((ml||[]).map(async n => ({
    nombre: n,
    link: `${sala.url}?t=${await crearMeetingToken(sala.name, n, true)}`
  })));
  // La paciente obtiene un link con un token real (no moderador) a su nombre
  const tokenPaciente = await crearMeetingToken(sala.name, paciente, false);
  const linkPaciente = `${sala.url}?t=${tokenPaciente}`;
  const linkMedicoGenerico = linksMedicos[0]?.link || sala.url;

  const turnoId = `turno-${Date.now()}`;
  await pool.query(`INSERT INTO turnos (id,paciente,fecha,hora,tipo,empresa,estado,sala,link_paciente,link_medico,links_medicos,motivo,diagnostico_previo,dias_reposo_previo,medico_tratante,telefono,paciente_presencial)
    VALUES ($1,$2,$3,$4,$5,$6,'pendiente',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [turnoId, paciente, fecha||new Date().toISOString().split('T')[0], hora||'', tipo||'Consulta', empresa||'',
     sala.name, linkPaciente, linkMedicoGenerico, JSON.stringify(linksMedicos), motivo||'',
     diagnostico_previo||'', parseInt(dias_reposo_previo)||0, medico_tratante||'', telefono||'', !!paciente_presencial]);
  for (const m of (ml||[])) await pool.query('INSERT INTO turno_medicos (turno_id,medico_nombre) VALUES ($1,$2) ON CONFLICT DO NOTHING', [turnoId, m]);
  await vincularASeguimientosAbiertos({ turnoId, nombre: paciente });

  return { turnoId, sala: sala.name, url: sala.url, linkPaciente, linkMedicoGenerico, linksMedicos };
}

// ===== REUNIONES (empresa/negocios — comparten Daily.co con los turnos, nada más) =====
// Sin dictamen, sin acta, sin "paciente": es agenda + videollamada + invitación, y listo.
app.post('/api/reuniones', authMiddleware, async (req, res) => {
  const { titulo, fecha, hora, motivo, invitados } = req.body;
  if (!titulo) return res.status(400).json({ error: 'Falta el título de la reunión' });
  if (!fecha || !hora) return res.status(400).json({ error: 'Indicá fecha y hora' });
  const listaInvitados = Array.isArray(invitados) ? invitados.filter(i => i && i.nombre) : [];
  try {
    const nombreSala = `medgrup-reunion-${Date.now()}`;
    const resp = await fetch('https://api.daily.co/v1/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${DAILY_API_KEY}` },
      body: JSON.stringify({
        name: nombreSala,
        properties: {
          enable_chat: true,
          exp: Math.floor(Date.now()/1000)+(60*60*24*30),
          max_participants: 20,
          enable_prejoin_ui: false,
          lang: 'es'
        }
      })
    });
    const sala = await resp.json();
    if (!resp.ok) { const e = new Error('No se pudo crear la sala de videollamada'); e.detalle = sala; throw e; }

    // El organizador (quien programa) entra como moderador/owner de la sala
    const tokenOrganizador = await crearMeetingToken(sala.name, req.usuario.nombre, true);
    const linkOrganizador = `${sala.url}?t=${tokenOrganizador}`;

    const reunionId = `reunion-${Date.now()}`;
    await pool.query(
      `INSERT INTO reuniones (id,titulo,fecha,hora,motivo,estado,sala,link_organizador,creado_por)
       VALUES ($1,$2,$3,$4,$5,'pendiente',$6,$7,$8)`,
      [reunionId, titulo, fecha, hora, motivo||'', sala.name, linkOrganizador, req.usuario.nombre]);

    // Cada invitado entra con su propio link a nombre suyo (no moderador)
    const invitadosCreados = [];
    for (const inv of listaInvitados) {
      const token = await crearMeetingToken(sala.name, inv.nombre, false);
      const link = `${sala.url}?t=${token}`;
      const r = await pool.query(
        `INSERT INTO reunion_invitados (reunion_id,nombre,email,telefono,link) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [reunionId, inv.nombre, inv.email||'', inv.telefono||'', link]);
      invitadosCreados.push(r.rows[0]);
    }

    // Invitación por email a quien tenga email cargado — si falla uno no se corta el resto
    const fechaTexto = new Date(fecha+'T12:00').toLocaleDateString('es-AR',{weekday:'long',day:'numeric',month:'long',year:'numeric'});
    for (const inv of invitadosCreados) inv.link = await shortLinks.shorten(inv.link, { days: 35 });
    for (const inv of invitadosCreados) {
      if (!inv.email) continue;
      const ok = await enviarEmail(inv.email, `Invitación: ${titulo}`, `
        <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;">
          <h2 style="color:#3a6ea8;">${escapeHtml(titulo)}</h2>
          <p>Hola ${escapeHtml(inv.nombre)},</p>
          <p>Te invitamos a una videollamada con MEDGRUP:</p>
          <p><strong>Fecha:</strong> ${fechaTexto}<br/><strong>Hora:</strong> ${hora} hs</p>
          ${motivo ? `<p><strong>Motivo:</strong> ${escapeHtml(motivo)}</p>` : ''}
          <p style="margin:24px 0;"><a href="${inv.link}" style="background:#3a6ea8;color:white;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:600;">Ingresar a la reunión</a></p>
          <p style="font-size:12px;color:#888;">Este link es personal, no lo compartas.</p>
        </div>`);
      if (ok) await pool.query('UPDATE reunion_invitados SET email_enviado=true WHERE id=$1', [inv.id]);
    }

    const invitadosFinales = (await pool.query('SELECT * FROM reunion_invitados WHERE reunion_id=$1 ORDER BY id', [reunionId])).rows;
    const cortos = new Map(invitadosCreados.map(i => [i.id, i.link]));
    res.json({ ok: true, reunion: { id: reunionId, titulo, fecha, hora, motivo, estado: 'pendiente' },
      invitados: invitadosFinales.map(i => ({ ...i, link: cortos.get(i.id) || i.link })) });
  } catch (err) { fallo(res, err, { detalle: err.detalle }); }
});

app.get('/api/reuniones', authMiddleware, async (req, res) => {
  try {
    const reuniones = (await pool.query('SELECT * FROM reuniones ORDER BY fecha DESC, hora DESC')).rows;
    const invitados = (await pool.query('SELECT * FROM reunion_invitados ORDER BY id')).rows;
    const porReunion = {};
    for (const i of invitados) { (porReunion[i.reunion_id] ||= []).push(i); }
    res.json({ ok: true, reuniones: reuniones.map(r => ({ ...r, invitados: porReunion[r.id] || [] })) });
  } catch (err) { fallo(res, err); }
});

// El link del organizador es siempre el mismo (quien programó la reunión) — cualquier otro
// usuario logueado que necesite entrar usa su link de invitado si lo tiene, o el organizador
// se lo comparte. No hay noción de "asignado" como en los turnos médicos.
app.get('/api/reuniones/:id/mi-link', authMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT sala, link_organizador, creado_por FROM reuniones WHERE id=$1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Reunión no encontrada' });
    const reunion = r.rows[0];
    // El link guardado es del organizador (quien la programó). Si OTRO usuario de la app
    // también entra desde "Reuniones" (ej. otro médico que participa), necesita su propio
    // token — si comparte el mismo link que el organizador, las dos sesiones pisan el mismo
    // participante y una puede echar a la otra de la sala.
    if (req.usuario.nombre === reunion.creado_por) {
      return res.json({ ok: true, link: reunion.link_organizador });
    }
    const token = await crearMeetingToken(reunion.sala, req.usuario.nombre, true);
    const linkPropio = `${reunion.link_organizador.split('?')[0]}?t=${token}`;
    res.json({ ok: true, link: linkPropio });
  } catch (err) { fallo(res, err); }
});

app.patch('/api/reuniones/:id/estado', authMiddleware, async (req, res) => {
  const { estado } = req.body;
  if (!['pendiente','en-curso','completado','cancelado'].includes(estado)) return res.status(400).json({ error: 'Estado inválido' });
  try {
    const r = await pool.query('UPDATE reuniones SET estado=$1 WHERE id=$2 RETURNING id', [estado, req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Reunión no encontrada' });
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

app.delete('/api/reuniones/:id', adminMiddleware, async (req, res) => {
  try {
    await pool.query('DELETE FROM reuniones WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

app.post('/api/crear-sala', authMiddleware, async (req, res) => {
  try {
    const r = await crearTurnoConVideollamada(req.body);
    res.json({ ok: true, sala: r.sala, url: r.url, url_medico: r.linkMedicoGenerico,
      links_medicos: r.linksMedicos, turno_id: r.turnoId, paciente: req.body.paciente });
  } catch (err) { fallo(res, err, { detalle: err.detalle }); }
});

// ===== LINK DE VIDEOLLAMADA DEL USUARIO AUTENTICADO =====
// El navegador no tiene que adivinar qué link le toca a cada médico comparando nombres:
// eso hacía que dos médicos cuyos nombres empiezan igual (p. ej. "Dr. ...") terminaran
// entrando con el token del otro, y Daily los reportaba con el nombre equivocado.
// Acá el servidor busca por nombre exacto y, si el médico no tenía link (porque lo
// agregaron al turno después de crearlo), le genera uno a su nombre y lo guarda.
app.get('/api/turnos/:id/mi-link', authMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT sala, links_medicos, link_paciente, link_medico FROM turnos WHERE id=$1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Turno no encontrado' });
    const t = r.rows[0];
    if (!t.sala) return res.status(400).json({ error: 'Este turno no tiene videollamada' });

    const asignado = await pool.query('SELECT 1 FROM turno_medicos WHERE turno_id=$1 AND medico_nombre=$2', [req.params.id, req.usuario.nombre]);
    if (!asignado.rows.length && req.usuario.rol !== 'admin') {
      return res.status(403).json({ error: 'No estás asignado a este turno' });
    }

    const links = Array.isArray(t.links_medicos) ? t.links_medicos
      : (typeof t.links_medicos === 'string' ? JSON.parse(t.links_medicos || '[]') : (t.links_medicos || []));
    const propio = links.find(l => l.nombre === req.usuario.nombre);
    if (propio) return res.json({ ok: true, link: propio.link });

    // Sin link propio: se emite uno a su nombre y queda guardado para las próximas veces.
    // La URL de la sala se saca de un link existente — nunca se arma a mano, porque el
    // dominio de Daily lo define la cuenta y adivinarlo daría un link roto sin avisar.
    const base = t.link_paciente || t.link_medico || links[0]?.link;
    if (!base) return res.status(500).json({ error: 'El turno no tiene la URL de la sala' });
    const urlSala = base.split('?')[0];
    const token = await crearMeetingToken(t.sala, req.usuario.nombre, true);
    const link = `${urlSala}?t=${token}`;
    links.push({ nombre: req.usuario.nombre, link });
    await pool.query('UPDATE turnos SET links_medicos=$1 WHERE id=$2', [JSON.stringify(links), req.params.id]);
    res.json({ ok: true, link, generado: true });
  } catch (err) { fallo(res, err); }
});

// ===== TURNO PRESENCIAL (consulta en consultorio, sin videollamada de Daily) =====
app.post('/api/crear-turno-presencial', authMiddleware, async (req, res) => {
  try {
    const { paciente, medicos: ml, tipo, fecha, hora, empresa, motivo, diagnostico_previo, dias_reposo_previo, medico_tratante, telefono } = req.body;
    if (!paciente) return res.status(400).json({ error: 'Falta el paciente' });
    const turnoId = `turno-${Date.now()}`;
    await pool.query(`INSERT INTO turnos (id,paciente,fecha,hora,tipo,empresa,estado,motivo,diagnostico_previo,dias_reposo_previo,medico_tratante,telefono,modalidad,paciente_presencial)
      VALUES ($1,$2,$3,$4,$5,$6,'pendiente',$7,$8,$9,$10,$11,'presencial',true)`,
      [turnoId, paciente, fecha||new Date().toISOString().split('T')[0], hora||'', tipo||'Consulta', empresa||'',
       motivo||'', diagnostico_previo||'', parseInt(dias_reposo_previo)||0, medico_tratante||'', telefono||'']);
    for (const m of (ml||[])) await pool.query('INSERT INTO turno_medicos (turno_id,medico_nombre) VALUES ($1,$2) ON CONFLICT DO NOTHING', [turnoId, m]);
    await vincularASeguimientosAbiertos({ turnoId, nombre: paciente });
    res.json({ ok: true, turno_id: turnoId, paciente });
  } catch (err) { fallo(res, err); }
});

// ===== CAMBIAR PASSWORD =====
app.post('/api/cambiar-password', authMiddleware, async (req, res) => {
  const { passwordActual, passwordNueva } = req.body;
  if (!passwordActual || !passwordNueva) return res.status(400).json({ error: 'Faltan datos' });
  { const debil = claveDebil(passwordNueva); if (debil) return res.status(400).json({ error: debil }); }
  try {
    const u = await pool.query('SELECT * FROM usuarios WHERE id=$1', [req.usuario.id]);
    if (!u.rows.length || !verifyPassword(passwordActual,u.rows[0].password_hash,SESSION_SECRET)) return res.status(401).json({ error: 'Contraseña actual incorrecta' });
    await pool.query('UPDATE usuarios SET password_hash=$1 WHERE id=$2', [hashPassword(passwordNueva), req.usuario.id]);
    await sessionStore.removeByEmail('staff', req.usuario.email, req.headers['x-session-token']).catch(() => {});
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// ===== EVENTOS =====
const EVENTOS_DEL_MEDICO = ['inicio_medico', 'union_medico', 'fin_consulta'];
app.post('/api/turnos/:id/eventos', authMiddleware, async (req, res) => {
  try {
    if (req.usuario.rol !== 'admin') {
      if (!EVENTOS_DEL_MEDICO.includes(req.body.tipo)) return res.status(403).json({ error: 'Ese evento no se puede registrar desde acá' });
      if (!(await puedeGestionarInformesDelTurno(req.params.id, req.usuario))) return res.status(403).json({ error: 'Este turno no está asignado a vos' });
    }
    const allowed=req.usuario.rol==='admin' ? ['inicio_medico','union_medico','union_paciente','fin_consulta','union_invitado'] : ['inicio_medico','union_medico','fin_consulta'];
    if(!allowed.includes(req.body.tipo)) return res.status(400).json({error:'Tipo de evento no permitido'});
    const evento = await insertEvent(pool,req.params.id,req.body.tipo,req.body.participante||req.usuario.nombre);
    res.json({ok:true,evento});
  } catch (err) { fallo(res, err); }
});
app.get('/api/turnos/:id/eventos', authMiddleware, async (req, res) => {
  try { const r = await pool.query('SELECT * FROM eventos_turno WHERE turno_id=$1 ORDER BY creado_en ASC', [req.params.id]); res.json({ ok: true, eventos: r.rows }); }
  catch (err) { fallo(res, err); }
});

// Un tercero que no es médico ni paciente pero necesita estar en la videollamada (ej. un
// administrativo de un penal, un perito, un familiar autorizado). Se le genera un link propio
// a su nombre contra la MISMA sala del turno, sin moderador — no se guarda en turno_medicos
// (esa tabla es de médicos, con matrícula/especialidad) ni en ningún lado: se arma al toque
// cada vez que se pide, así que no aparece luego en el acta como si fuera personal médico.
app.post('/api/turnos/:id/invitados', authMiddleware, async (req, res) => {
  const nombre = (req.body.nombre || '').trim();
  if (!nombre) return res.status(400).json({ error: 'Falta el nombre del invitado' });
  try {
    const t = await pool.query('SELECT sala, link_paciente FROM turnos WHERE id=$1', [req.params.id]);
    if (!t.rows.length) return res.status(404).json({ error: 'Turno no encontrado' });
    if (!t.rows[0].sala) return res.status(400).json({ error: 'Este turno todavía no tiene sala de videollamada' });
    const token = await crearMeetingToken(t.rows[0].sala, nombre, false, 'invitado');
    const base = (t.rows[0].link_paciente || '').split('?')[0];
    res.json({ ok: true, nombre, link: `${base}?t=${token}` });
  } catch (err) { fallo(res, err); }
});

// Editar hora/participante de un evento (solo admin)
app.patch('/api/eventos/:id', adminMiddleware, async (req, res) => {
  try {
    const { hora_arg, participante } = req.body;
    // hora_arg viene como "HH:MM:SS" en hora argentina — la convertimos a timestamp UTC para guardar
    if (hora_arg) {
      // Tomamos la fecha del evento original y le ponemos la hora argentina nueva
      const ev = await pool.query('SELECT creado_en FROM eventos_turno WHERE id=$1', [req.params.id]);
      if (!ev.rows.length) return res.status(404).json({ error: 'No encontrado' });
      const fechaOriginal = new Date(ev.rows[0].creado_en);
      // Fecha en Argentina (año/mes/día)
      const fechaARG = fechaOriginal.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }); // YYYY-MM-DD
      // Construir el nuevo timestamp combinando la fecha ARG con la hora ARG nueva
      const nuevoTimestamp = new Date(`${fechaARG}T${hora_arg}-03:00`); // -03:00 = Argentina
      await pool.query('UPDATE eventos_turno SET creado_en=$1 WHERE id=$2', [nuevoTimestamp.toISOString(), req.params.id]);
    }
    if (participante !== undefined) {
      await pool.query('UPDATE eventos_turno SET participante=$1 WHERE id=$2', [participante, req.params.id]);
    }
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// Eliminar un evento del acta (solo admin)
app.delete('/api/eventos/:id', adminMiddleware, async (req, res) => {
  try {
    await pool.query('DELETE FROM eventos_turno WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// ===== DICTÁMENES =====
app.get('/api/dictamenes', authMiddleware, async (req, res) => {
  try { const r = await pool.query(`SELECT d.* FROM dictamenes d ${req.usuario.rol === 'admin' ? '' : 'WHERE EXISTS (SELECT 1 FROM turno_medicos tm WHERE tm.turno_id=d.turno_id AND tm.medico_nombre=$1)'} ORDER BY d.creado_en DESC LIMIT 50`, req.usuario.rol === 'admin' ? [] : [req.usuario.nombre]); res.json(r.rows); }
  catch (err) { fallo(res, err); }
});
app.get('/api/dictamenes/turno/:turnoId', authMiddleware, async (req, res) => {
  try { const r = await pool.query('SELECT * FROM dictamenes WHERE turno_id=$1 ORDER BY creado_en DESC', [req.params.turnoId]); res.json({ ok: true, dictamenes: r.rows }); }
  catch (err) { fallo(res, err); }
});
app.get('/api/dictamenes/turno/:turnoId/medico', authMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM dictamenes WHERE turno_id=$1 AND medico=$2 ORDER BY creado_en DESC LIMIT 1', [req.params.turnoId, req.query.medico||'']);
    res.json({ ok: !r.rows.length?false:true, dictamen: r.rows[0]||null });
  } catch (err) { fallo(res, err); }
});
// Número correlativo por año que nunca se repite. Antes salía de contar las filas: si se borraba
// un turno con dictamen, el siguiente repetía un número ya impreso (y /verificar mostraba otro
// informe), dos altas simultáneas podían salir iguales, y el año estaba fijo en 2026.
async function conNumeroNuevo(prefijo, tabla, insertar) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tabla]);
    const anio = new Date().getFullYear();
    // Contador guardado que solo sube: si se borra el último dictamen, su número no vuelve a
    // salir. La primera vez arranca del mayor número existente (o de la cantidad de filas, que
    // es lo que usaba el método anterior, si es mayor).
    const clave = `numero_${prefijo}_${anio}`;
    const guardado = await client.query('SELECT valor FROM configuracion WHERE clave=$1', [clave]);
    const existentes = await client.query(
      `SELECT COALESCE(MAX(CAST(substring(numero from '([0-9]+)$') AS INTEGER)), 0) AS max,
              COUNT(*) FILTER (WHERE numero LIKE $1) AS cant
       FROM ${tabla} WHERE numero LIKE $1`, [`${prefijo}-${anio}-%`]);
    const ultimo = guardado.rows.length ? Number(guardado.rows[0].valor)
      : Math.max(Number(existentes.rows[0].max), Number(existentes.rows[0].cant));
    const siguiente = Math.max(ultimo, Number(existentes.rows[0].max)) + 1;
    await client.query(
      `INSERT INTO configuracion (clave, valor) VALUES ($1,$2)
       ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor, actualizado_en=NOW()`, [clave, String(siguiente)]);
    const numero = `${prefijo}-${anio}-${String(siguiente).padStart(4, '0')}`;
    const fila = await insertar(client, numero);
    await client.query('COMMIT');
    return fila;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally { client.release(); }
}

app.post('/api/dictamenes', authMiddleware, async (req, res) => {
  try {
    if (!await puedeGestionarInformesDelTurno(req.body.turno_id,req.usuario)) return res.status(403).json({error:'No estás asignado a este turno'});
    const { turno_id,paciente,medico,empresa,fecha_consulta,hora_inicio,duracion,paciente_dni,edad,obra_social,profesion,antecedentes,hallazgos,conclusion,aptitud,dias_reposo,derivacion,indicaciones,sala,matricula,especialidad,
      apellido_nombre,fecha_nacimiento,lugar_nacimiento,estado_civil,estudios,puesto,antiguedad,situacion_licencia,metodologia,analisis,diagnostico_cie,informe_editado } = req.body;
    if (informe_editado !== undefined && (typeof informe_editado !== 'string' || !informe_editado.trim())) {
      return res.status(400).json({error:'El texto del informe no puede estar vacío'});
    }
    const dictamen = await conNumeroNuevo('DICT', 'dictamenes', (client, numero) => client.query(`INSERT INTO dictamenes
      (numero,turno_id,paciente,medico,empresa,fecha_consulta,hora_inicio,duracion,aptitud,dias_reposo,derivacion,indicaciones,sala,
       paciente_dni,edad,obra_social,profesion,antecedentes,hallazgos,conclusion,matricula,especialidad,
       apellido_nombre,fecha_nacimiento,lugar_nacimiento,estado_civil,estudios,puesto,antiguedad,situacion_licencia,metodologia,analisis,diagnostico_cie,informe_editado)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34) RETURNING *`,
      [numero,turno_id,paciente,medico,empresa,fecha_consulta,hora_inicio,duracion,aptitud,dias_reposo||0,
       derivacion||'Sin derivación',indicaciones||'',sala||'',paciente_dni||'',edad||'',obra_social||'',profesion||'',
       antecedentes||'',hallazgos||'',conclusion||'',matricula||'',especialidad||'Medicina Laboral',
       apellido_nombre||'',fecha_nacimiento||'',lugar_nacimiento||'',estado_civil||'',estudios||'',
       puesto||'',antiguedad||'',situacion_licencia||'',metodologia||'',analisis||'',diagnostico_cie||'',informe_editado??null]).then(r => r.rows[0]));
    // Emitir el informe es lo que cierra un caso de ausentismo: es lo que se factura
    await avanzarCasoDelTurno(turno_id, 'resuelto');
    res.json({ ok: true, dictamen, numero: dictamen.numero });
  } catch (err) { fallo(res, err); }
});
app.patch('/api/dictamenes/:id', authMiddleware, async (req, res) => {
  const db=await pool.connect();
  try {
    const { informe_editado } = req.body;
    if (informe_editado !== undefined && (typeof informe_editado !== 'string' || !informe_editado.trim())) {
      return res.status(400).json({ error: 'El texto del informe no puede estar vacío' });
    }
    await db.query('BEGIN');
    const chk = await db.query('SELECT id FROM dictamenes WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!chk.rows.length) {
      await db.query('ROLLBACK');
      return res.status(404).json({ error: 'No encontrado' });
    }
    await db.query(`INSERT INTO dictamen_revisiones (dictamen_id,contenido,firmas,editado_por)
      SELECT d.id,to_jsonb(d),COALESCE((SELECT jsonb_agg(to_jsonb(f)) FROM firmas_dictamen f WHERE f.dictamen_id=d.id),'[]'::jsonb),$2
      FROM dictamenes d WHERE d.id=$1`,[req.params.id,req.usuario.nombre]);
    // El dictamen queda editable siempre, sin límite de horas — el médico tiene que poder
    // corregirlo a mano (o con la IA) el tiempo que haga falta, no solo el mismo día.
    const esAdmin = req.usuario.rol === 'admin';

    const {
      aptitud, dias_reposo, derivacion, indicaciones,
      paciente_dni, edad, obra_social, profesion,
      antecedentes, hallazgos, conclusion,
      apellido_nombre, fecha_nacimiento, lugar_nacimiento, estado_civil,
      estudios, puesto, antiguedad, situacion_licencia,
      metodologia, analisis, diagnostico_cie,
      // Campos extra editables solo por admin
      medico, matricula, especialidad, paciente, empresa, sin_semiologico, sin_aptitud
    } = req.body;

    if (esAdmin) {
      // Admin: actualiza todos los campos incluidos médico, matrícula, especialidad, nombre paciente
      await db.query(`UPDATE dictamenes SET
        aptitud=COALESCE($1,aptitud), dias_reposo=COALESCE($2,dias_reposo),
        derivacion=COALESCE($3,derivacion), indicaciones=COALESCE($4,indicaciones),
        paciente_dni=COALESCE($5,paciente_dni), edad=COALESCE($6,edad),
        obra_social=COALESCE($7,obra_social), profesion=COALESCE($8,profesion),
        antecedentes=COALESCE($9,antecedentes), hallazgos=COALESCE($10,hallazgos),
        conclusion=COALESCE($11,conclusion),
        apellido_nombre=COALESCE($12,apellido_nombre), fecha_nacimiento=COALESCE($13,fecha_nacimiento),
        lugar_nacimiento=COALESCE($14,lugar_nacimiento), estado_civil=COALESCE($15,estado_civil),
        estudios=COALESCE($16,estudios), puesto=COALESCE($17,puesto),
        antiguedad=COALESCE($18,antiguedad), situacion_licencia=COALESCE($19,situacion_licencia),
        metodologia=COALESCE($20,metodologia), analisis=COALESCE($21,analisis),
        diagnostico_cie=COALESCE($22,diagnostico_cie),
        medico=COALESCE($23,medico), matricula=COALESCE($24,matricula),
        especialidad=COALESCE($25,especialidad), paciente=COALESCE($26,paciente),
        empresa=COALESCE($27,empresa), sin_semiologico=COALESCE($28,sin_semiologico),
        sin_aptitud=COALESCE($29,sin_aptitud)
        WHERE id=$30`,
        [aptitud, dias_reposo, derivacion, indicaciones, paciente_dni, edad,
         obra_social, profesion, antecedentes, hallazgos, conclusion,
         apellido_nombre, fecha_nacimiento, lugar_nacimiento, estado_civil,
         estudios, puesto, antiguedad, situacion_licencia, metodologia, analisis, diagnostico_cie,
         medico||null, matricula||null, especialidad||null, paciente||null, empresa||null,
         sin_semiologico === undefined ? null : !!sin_semiologico,
         sin_aptitud === undefined ? null : !!sin_aptitud,
         req.params.id]);
    } else {
      await db.query(`UPDATE dictamenes SET
        aptitud=COALESCE($1,aptitud), dias_reposo=COALESCE($2,dias_reposo),
        derivacion=COALESCE($3,derivacion), indicaciones=COALESCE($4,indicaciones),
        paciente_dni=COALESCE($5,paciente_dni), edad=COALESCE($6,edad),
        obra_social=COALESCE($7,obra_social), profesion=COALESCE($8,profesion),
        antecedentes=COALESCE($9,antecedentes), hallazgos=COALESCE($10,hallazgos),
        conclusion=COALESCE($11,conclusion),
        apellido_nombre=COALESCE($12,apellido_nombre), fecha_nacimiento=COALESCE($13,fecha_nacimiento),
        lugar_nacimiento=COALESCE($14,lugar_nacimiento), estado_civil=COALESCE($15,estado_civil),
        estudios=COALESCE($16,estudios), puesto=COALESCE($17,puesto),
        antiguedad=COALESCE($18,antiguedad), situacion_licencia=COALESCE($19,situacion_licencia),
        metodologia=COALESCE($20,metodologia), analisis=COALESCE($21,analisis),
        diagnostico_cie=COALESCE($22,diagnostico_cie), sin_semiologico=COALESCE($23,sin_semiologico),
        sin_aptitud=COALESCE($24,sin_aptitud)
        WHERE id=$25`,
        [aptitud, dias_reposo, derivacion, indicaciones, paciente_dni, edad,
         obra_social, profesion, antecedentes, hallazgos, conclusion,
         apellido_nombre, fecha_nacimiento, lugar_nacimiento, estado_civil,
         estudios, puesto, antiguedad, situacion_licencia, metodologia, analisis, diagnostico_cie,
         sin_semiologico === undefined ? null : !!sin_semiologico,
         sin_aptitud === undefined ? null : !!sin_aptitud,
         req.params.id]);
    }
    if (informe_editado !== undefined) {
      await db.query('UPDATE dictamenes SET informe_editado=$1 WHERE id=$2', [informe_editado, req.params.id]);
    }
    await db.query('DELETE FROM firmas_dictamen WHERE dictamen_id=$1',[req.params.id]);
    await db.query('UPDATE dictamenes SET firma_doctor=NULL, pdf_firmado=NULL, pdf_firmado_nombre=NULL, pdf_firmado_fecha=NULL WHERE id=$1',[req.params.id]);
    await db.query('COMMIT');
    res.json({ ok: true, requiere_firma:true });
  } catch (err) { await db.query('ROLLBACK'); res.status(500).json({ error: 'No se pudo actualizar el informe' }); }
  finally { db.release(); }
});

// Traer un dictamen individual por id (para el modal de edición admin)
app.get('/api/dictamenes/:id/datos', authMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM dictamenes WHERE id=$1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'No encontrado' });
    res.json({ ok: true, dictamen: r.rows[0] });
  } catch (err) { fallo(res, err); }
});

// ===== VERIFICACIÓN PÚBLICA DE DOCUMENTOS (QR en los PDFs) =====
// No expone datos médicos ni el paciente — solo confirma autenticidad, emisor y destinatario.
app.get('/verificar/:numero', async (req, res) => {
  const numero = req.params.numero;
  try {
    let info = null;
    if (numero.startsWith('DICT-')) {
      const r = await pool.query('SELECT numero, medico, empresa, especialidad, matricula, creado_en FROM dictamenes WHERE numero=$1', [numero]);
      if (r.rows.length) {
        const d = r.rows[0];
        info = {
          tipo: 'Informe médico-laboral',
          emitidoPor: d.medico + (d.especialidad ? ' — ' + d.especialidad : '') + (d.matricula ? ' (MN/MP ' + d.matricula + ')' : ''),
          empresa: d.empresa,
          fecha: d.creado_en
        };
      }
    } else if (numero.startsWith('PRES-')) {
      const r = await pool.query('SELECT numero, empresa, creado_en FROM presupuestos WHERE numero=$1', [numero]);
      if (r.rows.length) {
        const p = r.rows[0];
        info = { tipo: 'Presupuesto de servicios', emitidoPor: 'MEDGRUP Servicio Médico', empresa: p.empresa, fecha: p.creado_en };
      }
    }
    const fechaFmt = info ? new Date(info.fecha).toLocaleDateString('es-AR', { day:'2-digit', month:'long', year:'numeric', timeZone:'America/Argentina/Buenos_Aires' }) : '';
    const html = `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Verificación de documento — MEDGRUP</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=DM+Mono:wght@400;500&display=swap');
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:'DM Sans',sans-serif;background:#eef3f9;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;}
.card{background:white;border-radius:20px;padding:2.5rem;max-width:440px;width:100%;box-shadow:0 20px 60px rgba(42,80,128,0.15);text-align:center;}
.logo{height:44px;margin-bottom:1.5rem;}
.icono{width:64px;height:64px;border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 1.25rem;}
.icono.ok{background:#eaf5f0;}
.icono.error{background:#fdf0f0;}
h1{font-size:18px;margin-bottom:8px;}
h1.ok{color:#1e6640;}
h1.error{color:#b02a2a;}
.numero{font-family:'DM Mono',monospace;font-size:13px;color:#3a6ea8;background:#f4f7fb;padding:4px 12px;border-radius:20px;display:inline-block;margin-bottom:1.25rem;}
.datos{text-align:left;background:#f4f7fb;border-radius:12px;padding:16px 18px;font-size:13.5px;line-height:1.5;color:#1a2433;}
.datos > div{margin-bottom:10px;}
.datos > div:last-child{margin-bottom:0;}
.datos strong{color:#5a6575;font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:0.4px;display:block;margin-bottom:2px;}
.footer{margin-top:1.75rem;font-size:11px;color:#97a3b4;}
</style></head><body>
<div class="card">
  <img src="/logo.png" alt="MEDGRUP" class="logo"/>
  ${info ? `
    <div class="icono ok"><svg viewBox="0 0 24 24" fill="none" stroke="#1e6640" stroke-width="2" width="30" height="30"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22,4 12,14.01 9,11.01"/></svg></div>
    <h1 class="ok">Documento auténtico</h1>
    <div class="numero">${numero}</div>
    <div class="datos">
      <div><strong>Tipo de documento</strong>${info.tipo}</div>
      <div><strong>Emitido por</strong>${info.emitidoPor}</div>
      <div><strong>Para</strong>${info.empresa}</div>
      <div><strong>Fecha de emisión</strong>${fechaFmt}</div>
    </div>
  ` : `
    <div class="icono error"><svg viewBox="0 0 24 24" fill="none" stroke="#b02a2a" stroke-width="2" width="30" height="30"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg></div>
    <h1 class="error">Documento no encontrado</h1>
    <div style="font-size:13.5px;color:#5a6575;">El número <strong>${numero}</strong> no corresponde a ningún documento emitido por MEDGRUP, o fue dado de baja.</div>
  `}
  <div class="footer">MEDGRUP Servicio Médico Laboral · Verificación de autenticidad</div>
</div>
</body></html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) { res.status(500).send('Error interno del servidor'); }
});

// ===== PDF INFORME =====
// Los informes y actas tienen datos de salud: se piden con sesión (del equipo o de la empresa)
// y solo los ve quien tiene que ver ese turno. Antes bastaba con el número del dictamen, que
// es correlativo, para descargar cualquiera.
async function puedeVerDictamen(d, req) {
  if (req.empresa) {
    if (d.turno_id) return turnoVisiblePara(d.turno_id, req);
    return !!d.empresa && d.empresa === req.empresa.nombre;
  }
  if (req.usuario.rol === 'admin' || d.medico === req.usuario.nombre) return true;
  return d.turno_id ? puedeGestionarInformesDelTurno(d.turno_id, req.usuario) : false;
}

app.get('/api/dictamenes/:id/pdf', authMedgrupOEmpresa, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM dictamenes WHERE id=$1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'No encontrado' });
    const d = r.rows[0];
    if (!(await puedeVerDictamen(d, req))) return res.status(403).json({ error: 'No tenés acceso a este informe' });
    // Los campos redactados por la IA (o tipeados a mano) se imprimen tal cual, sin intérprete
    // de markdown: si alguno trae **negrita** o __negrita__ suelta, se limpia antes de armar el HTML.
    for (const campo of ['metodologia','antecedentes','hallazgos','analisis','conclusion','situacion_licencia','indicaciones','aptitud_texto']) {
      if (d[campo]) d[campo] = limpiarMarkdown(d[campo]);
    }
    const otros = d.turno_id ? (await pool.query('SELECT * FROM dictamenes WHERE turno_id=$1 AND id!=$2 ORDER BY creado_en ASC', [d.turno_id, d.id])).rows : [];
    const todos = [d, ...otros];

    // Firmas de junta médica (médicos que firmaron este dictamen desde su propia sesión)
    const firmasJunta = (await pool.query(
      'SELECT * FROM firmas_dictamen WHERE dictamen_id=$1 ORDER BY firmado_en ASC', [d.id])).rows;

    const fechaEmision = new Date(d.creado_en).toLocaleDateString('es-AR', { year:'numeric',month:'long',day:'numeric',timeZone:'America/Argentina/Buenos_Aires' });
    const fechaConsulta = d.fecha_consulta ? new Date(d.fecha_consulta).toLocaleDateString('es-AR', { day:'2-digit',month:'2-digit',year:'numeric',timeZone:'America/Argentina/Buenos_Aires' }) : '—';
    const qrVerificacion = await generarQRDataUrl(d.numero);
    // Antes se agregaba sola una línea por médico diciendo "Evaluación remota vía MEDGRUP
    // Telemedicina". Sobraba —los profesionales ya constan al pie con su matrícula— y encima
    // era falsa cuando la evaluación fue presencial. La metodología la redacta el médico.
    const integrantesHtml = '';

    // Médicos asignados al turno: se listan al pie aunque todavía no hayan firmado ni
    // cargado dictamen propio, con la especialidad y matrícula de su perfil.
    const medicosDelTurno = d.turno_id
      ? (await pool.query('SELECT medico_nombre FROM turno_medicos WHERE turno_id=$1 ORDER BY medico_nombre', [d.turno_id])).rows.map(x => x.medico_nombre)
      : [];
    const nombresAlPie = [...new Set([...todos.map(m => m.medico), ...firmasJunta.map(f => f.medico_nombre), ...medicosDelTurno])].filter(Boolean);
    const perfilesPie = nombresAlPie.length
      ? (await pool.query('SELECT nombre, matricula, especialidad FROM medicos WHERE nombre = ANY($1::text[])', [nombresAlPie])).rows
      : [];
    const perfilPie = nombre => perfilesPie.find(p => p.nombre === nombre) || {};
    // Hay matrículas cargadas como "MN 102128 / MP 603", que ya traen el prefijo adentro:
    // anteponerle "MN/MP" otra vez imprimía "MN/MP MN 102128 / MP 603".
    const rotuloMatricula = m => !m ? '' : (/^(MN|MP|M\.N|M\.P)/i.test(String(m).trim()) ? m : 'MN/MP ' + m);

    // Determinar tipo de informe según el turno (se usa acá abajo para el pie de firmas y más
    // abajo para el título del documento)
    let turnoInfo = null;
    if (d.turno_id) {
      const tr = await pool.query('SELECT tipo, fecha, hora, modalidad FROM turnos WHERE id=$1', [d.turno_id]);
      if (tr.rows.length) turnoInfo = tr.rows[0];
    }

    // El pie es de los profesionales que intervinieron, no de quien cargó el informe en el
    // sistema. Cuando lo carga el admin por el médico, el autor del dictamen es "Administrador":
    // sin matrícula y sin especialidad, firmando un documento médico-legal. Se lo deja afuera.
    const esProfesional = nombre =>
      perfilesPie.some(p => p.nombre === nombre) ||
      medicosDelTurno.includes(nombre) ||
      firmasJunta.some(f => f.medico_nombre === nombre);

    // Bloque de firmas: autor + otros dictámenes + firmas de junta (sin duplicar)
    const firmantesRender = [];
    for (const m of todos) {
      if (!esProfesional(m.medico)) continue;
      const esAutor = m.medico === d.medico;
      firmantesRender.push({
        nombre: m.medico,
        especialidad: m.especialidad || perfilPie(m.medico).especialidad || 'Medicina Laboral',
        matricula: m.matricula || perfilPie(m.medico).matricula || '',
        img: (esAutor && d.firma_doctor) ? d.firma_doctor : (m.firma_doctor || null)
      });
    }
    for (const f of firmasJunta) {
      if (!firmantesRender.some(x => x.nombre === f.medico_nombre)) {
        // Estos datos no los escribe el médico: son una copia automática de su perfil tomada
        // al firmar. Si en ese momento el perfil no se encontraba, quedó guardado el valor por
        // defecto "Medicina Laboral", así que manda lo que hoy figura en el perfil.
        firmantesRender.push({
          nombre: f.medico_nombre,
          especialidad: perfilPie(f.medico_nombre).especialidad || f.especialidad || 'Medicina Laboral',
          matricula: perfilPie(f.medico_nombre).matricula || f.matricula || '',
          img: f.firma_base64 || null
        });
      } else {
        // Ya está en la lista (p.ej. médico del turno sin dictamen propio): asignarle su firma
        const idx = firmantesRender.findIndex(x => x.nombre === f.medico_nombre);
        if (idx >= 0 && !firmantesRender[idx].img) firmantesRender[idx].img = f.firma_base64 || null;
      }
    }
    for (const nombre of medicosDelTurno) {
      if (firmantesRender.some(x => x.nombre === nombre)) continue;
      const p = perfilPie(nombre);
      firmantesRender.push({
        nombre,
        especialidad: p.especialidad || 'Medicina Laboral',
        matricula: p.matricula || '',
        img: null
      });
    }
    // Red de contención: si el filtro dejó el pie vacío —un informe viejo cargado por alguien
    // que ya no está en el equipo— vale más mostrar al autor que emitir un informe sin firma.
    if (!firmantesRender.length && d.medico) {
      firmantesRender.push({
        nombre: d.medico,
        especialidad: d.especialidad || 'Medicina Laboral',
        matricula: d.matricula || '',
        img: d.firma_doctor || null
      });
    }
    // En una auditoría psiquiátrica no corresponde firmar como médico del trabajo: se saca esa
    // parte de la especialidad, solo para este tipo de informe. El perfil del médico no se toca.
    if (turnoInfo?.tipo === 'Auditoría psiquiátrica') {
      firmantesRender.forEach(m => { m.especialidad = (m.especialidad || '').replace(/\s*y\s*Médico del Trabajo\s*/i, '').trim() || m.especialidad; });
    }

    const firmasHtml = firmantesRender.map(m => {
      const firmaImg = m.img
        ? `<img src="data:image/png;base64,${escapeHtml(m.img)}" alt="firma" style="max-width:170px;max-height:52px;object-fit:contain;margin-bottom:2px;"/>`
        : `<div style="width:170px;border-bottom:1.5px solid #1a1916;margin:0 auto 6px;height:30px;"></div>`;
      // break-inside: sin esto la impresión parte el bloque y el renglón de firma queda en una
      // hoja con el nombre y la matrícula en la siguiente
      return `<div style="text-align:center;flex:1;min-width:180px;break-inside:avoid;page-break-inside:avoid;">${firmaImg}<div style="font-size:12px;font-weight:600;">${escapeHtml(m.nombre)}</div><div style="font-size:10px;color:#5a5750;">${escapeHtml(m.especialidad)}</div><div style="font-size:9.5px;color:#9a9790;">${rotuloMatricula(m.matricula)}</div></div>`;
    }).join('');

    // Trazabilidad de firmas de junta para el pie del documento
    // El detalle de fecha, hora y hash de cada firma queda registrado en la base, pero no se
    // imprime en el documento: al pie alcanza con el código de verificación.
    const trazaFirmasHtml = '';
    // Las secciones vacías no se imprimen. Para que no queden huecos en la numeración
    // (III … V, como si faltara una sección), se numeran a medida que se van armando.
    let seccion = 0;
    const n = () => ++seccion;
    const romano = i => ['I','II','III','IV','V','VI','VII','VIII','IX','X'][i-1] || String(i);


    // El control de ausentismo no se informa como una evaluación clínica: alcanza con qué
    // refirió el trabajador y si estaba en su domicilio. Por eso lleva su propio formato,
    // corto. Los demás controles del módulo (examen periódico) usan el informe de siempre.
    let casoControl = null, verificacion = null;
    if (d.turno_id) {
      const c = await pool.query(
        `SELECT * FROM casos_ausentismo
         WHERE turno_id=$1 AND COALESCE(tipo_control,'ausentismo')='ausentismo' LIMIT 1`, [d.turno_id]);
      casoControl = c.rows[0] || null;
      if (casoControl) {
        // La verificación de ubicación la produjo el sistema, no el médico: se imprime desde
        // el registro de ingresos y no desde el dictado, que es lo que le da valor probatorio.
        const v = await pool.query(
          `SELECT distancia_metros, creado_en FROM ingresos_ubicacion
           WHERE caso_id=$1 AND resultado='aceptado' ORDER BY creado_en DESC LIMIT 1`, [casoControl.id]);
        verificacion = v.rows[0] || null;
      }
    }
    const tipoConsulta = turnoInfo?.tipo || 'Evaluación Médico-Laboral';

    // Datos extendidos (pueden venir de la IA o estar vacíos)
    const apellidoNombre = d.apellido_nombre || d.paciente?.toUpperCase() || '—';
    const fechaNac = d.fecha_nacimiento || '—';
    const lugarNac = d.lugar_nacimiento || '—';
    const estadoCivil = d.estado_civil || '—';
    const estudios = d.estudios || '—';
    const puesto = d.puesto || d.profesion || '—';
    const antiguedad = d.antiguedad || '—';
    const sitLicencia = d.situacion_licencia || '—';
    // El texto por defecto solo aplica a informes viejos que nunca tuvieron metodología cargada.
    // Si el médico la borró a propósito (queda como texto vacío), la sección no se imprime:
    // ese texto habla de un examen semiológico y de videollamada, y no siempre corresponde.
    const metodologia = (d.metodologia === null || d.metodologia === undefined)
      ? `Se procedió a la realización de una evaluación pericial semiestructurada por vía telemática el día de la fecha, bajo estricto encuadre profesional. El abordaje comprendió el examen semiológico directo, el rastreo de psicodinamismos, el análisis de factores etiológicos y psicopatológicos preexistentes, así como la compulsa de la documentación médica obrante en el legajo.\n\nSe deja expresa constancia de que el presente dictamen se emite en el marco de la legislación vigente de Medicina del Trabajo, garantizando el resguardo y la protección de los datos personales del examinado.`
      : d.metodologia;
    const analisis = d.analisis || '';
    const diagCIE = d.diagnostico_cie || '';

    const textoEditado = d.informe_editado?.trim();
    const bloqueTextoEditado = texto => `<p style="white-space:pre-wrap;overflow-wrap:anywhere;">${escapeHtml(texto)}</p>`;

    // ===== FORMATO AUDITORÍA (controles domiciliarios) =====
    if (casoControl) {
      // El control de ausentismo es sorpresa: la hora del turno es solo el casillero que
      // necesita la agenda. Lo que vale —y lo que va al informe— es cuándo arrancó de verdad.
      const inicioReal = casoControl.control_iniciado_en ? new Date(casoControl.control_iniciado_en) : null;
      const horaControl = inicioReal
        ? inicioReal.toLocaleTimeString('es-AR', { hour:'2-digit',minute:'2-digit',hour12:false,timeZone:ZONA_ARG })
        : (d.hora_inicio || turnoInfo?.hora || '');
      const fechaControl = inicioReal
        ? inicioReal.toLocaleDateString('es-AR', { day:'2-digit',month:'2-digit',year:'numeric',timeZone:ZONA_ARG })
        : fechaConsulta;
      const esPresencial = turnoInfo?.modalidad === 'presencial';
      const modalidad = esPresencial
        ? 'Visita médica domiciliaria'
        : 'Control remoto por videollamada a través de la plataforma MEDGRUP';
      const radio = casoControl.radio_metros || 300;
      // Corrección de presentación solicitada para este dictamen: omitir la leyenda
      // negativa, sin modificar el registro de ubicación ni afirmar una verificación.
      const omitirLeyendaSinVerificacion = d.numero === 'DICT-2026-0015';
      const bloqueUbicacion = verificacion
        ? `<div class="dato"><span class="dato-lbl">Verificación de ubicación:</span> Confirmada a las ${new Date(verificacion.creado_en).toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit',hour12:false,timeZone:'America/Argentina/Buenos_Aires'})} hs, a ${Math.round(verificacion.distancia_metros)} m del domicilio informado (radio admitido: ${radio} m).</div>`
        : (esPresencial || omitirLeyendaSinVerificacion ? '' : `<div class="dato"><span class="dato-lbl">Verificación de ubicación:</span> Sin verificación de ubicación registrada para este control.</div>`);

      // El cuerpo se arma con lo que dictó el médico. Lo que no dictó, no se imprime: el
      // informe sale corto antes que relleno.
      const cuerpoEditado = textoEditado?.split(/^INFORME\s*$/m).at(-1).replace(/\nFirma y sello del profesional actuante\s*$/i, '').trim();
      const cuerpo = cuerpoEditado ? bloqueTextoEditado(cuerpoEditado) : [d.metodologia, analisis, (d.hallazgos && !d.sin_semiologico) ? d.hallazgos : '', d.conclusion]
        .filter(x => x && String(x).trim())
        .map(x => `<p style="white-space:pre-wrap;">${escapeHtml(x)}</p>`).join('');

      // Un control remoto vale tanto como lo que pueda probar. Esta constancia es lo que
      // sostiene que la evaluación fue a distancia pero sobre la persona correcta y en su
      // domicilio, y por eso se emite únicamente cuando el registro lo respalda: sin una
      // verificación aceptada no se afirma nada.
      const constanciaGeo = verificacion ? `<div class="constancia">
  <strong>Constancia de validez del control remoto.</strong> El presente control se realizó en
  modalidad remota por videollamada a través de la plataforma MEDGRUP, con verificación de
  geolocalización del dispositivo del/de la trabajador/a como condición de ingreso. El sistema
  registró su posición a las ${new Date(verificacion.creado_en).toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit',hour12:false,timeZone:ZONA_ARG})} hs,
  a ${Math.round(verificacion.distancia_metros)} metros del domicilio informado por la empresa y
  dentro del radio admitido de ${radio} metros, constatándose que el/la trabajador/a
  <strong>se encontraba en su domicilio al momento del control</strong>. La verificación fue
  generada automáticamente por la plataforma, sin intervención manual, y su registro —junto con
  todos los intentos de ingreso— queda asentado en el sistema, lo que otorga al presente informe
  carácter fidedigno respecto de la identidad del evaluado, de la fecha y hora, y del lugar en
  que se encontraba.
</div>` : '';

      const htmlAuditoria = `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"/>
<title>Informe ${escapeHtml(d.numero)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:Arial,Helvetica,sans-serif;color:#1a1916;background:white;padding:38px 46px;font-size:12.5px;line-height:1.7;}
.header{display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:14px;border-bottom:2px solid #3a6ea8;margin-bottom:14px;}
.logo-img{height:40px;width:auto;object-fit:contain;}
.doc-ref{text-align:right;font-size:10.5px;color:#5a5750;line-height:1.7;}
.doc-numero{font-family:'DejaVu Sans Mono',monospace;font-size:12.5px;font-weight:600;color:#3a6ea8;}
h1{font-size:14px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;text-decoration:underline;margin-bottom:14px;}
h2{font-size:12.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.3px;text-decoration:underline;margin:18px 0 8px;}
p{margin-bottom:9px;text-align:justify;}
.dato{margin-bottom:3px;}
.dato-lbl{font-weight:700;text-decoration:underline;}
.constancia{margin-top:16px;background:#f4f7fb;border-left:3px solid #3a6ea8;border-radius:6px;padding:11px 15px;font-size:11px;line-height:1.65;color:#2a5080;text-align:justify;break-inside:avoid;page-break-inside:avoid;}
/* El pie de firma se imprime entero o pasa completo a la hoja siguiente: un renglón de firma
   separado de su nombre y matrícula no identifica a nadie. */
.bloque-firmas{margin-top:38px;break-inside:avoid;page-break-inside:avoid;}
.firma-tit{font-size:12.5px;font-weight:700;text-decoration:underline;}
.firmas-row{display:flex;gap:30px;flex-wrap:wrap;margin-top:14px;}
.hash{margin-top:20px;text-align:right;font-size:8px;color:#9a9790;font-family:'DejaVu Sans Mono',monospace;}
.wm{margin-top:12px;text-align:center;font-size:9px;color:#c8c4be;font-family:'DejaVu Sans Mono',monospace;border-top:1px solid #eee;padding-top:8px;}
@media print{body{padding:20px 28px;}}
</style></head><body>

<div class="header">
  <div style="display:flex;align-items:center;gap:11px;">
    <img src="/logo.png" alt="MEDGRUP" class="logo-img"/>
    <div>
      <div style="font-size:17px;font-weight:700;color:#3a6ea8;letter-spacing:-0.3px;">MEDGRUP – SERVICIO MÉDICO</div>
      <div style="font-size:11px;font-weight:600;color:#1a1916;">${escapeHtml(d.empresa||'—')}</div>
    </div>
  </div>
  <div style="display:flex;align-items:flex-start;gap:12px;">
    <div class="doc-ref">
      <div class="doc-numero">${escapeHtml(d.numero)}</div>
      <div>Tierra del Fuego, ${fechaEmision}</div>
      <div style="margin-top:2px;">RESERVADO Y CONFIDENCIAL</div>
    </div>
    ${qrVerificacion ? `<div style="text-align:center;flex-shrink:0;"><img src="${qrVerificacion}" alt="QR de verificación" style="width:56px;height:56px;"/><div style="font-size:6.5px;color:#9a9790;font-family:'DejaVu Sans Mono',monospace;margin-top:2px;">Verificar</div></div>` : ''}
  </div>
</div>

<h1>Informe de auditoría médica laboral</h1>

<div class="dato"><span class="dato-lbl">Empresa:</span> ${escapeHtml(d.empresa||'—')}</div>
<div class="dato"><span class="dato-lbl">Trabajador/a evaluado/a:</span> ${apellidoNombre}</div>
${d.paciente_dni?`<div class="dato"><span class="dato-lbl">DNI:</span> ${escapeHtml(d.paciente_dni)}</div>`:''}
<div class="dato"><span class="dato-lbl">Motivo del control:</span> ${turnoInfo?.tipo || 'Control de ausentismo'}</div>

<h2>Fecha y hora del control</h2>
<div class="dato"><span class="dato-lbl">Fecha:</span> ${fechaControl}</div>
${horaControl?`<div class="dato"><span class="dato-lbl">Hora de inicio del control:</span> ${horaControl} hs</div>`:''}
<div class="dato"><span class="dato-lbl">Modalidad:</span> ${modalidad}</div>
${casoControl.domicilio?`<div class="dato"><span class="dato-lbl">Domicilio informado:</span> ${escapeHtml(casoControl.domicilio)}</div>`:''}
${casoControl?.excepcion_geo ? '' : bloqueUbicacion}

<h2>Informe</h2>
${cuerpo || '<p style="color:#9a9790;font-style:italic;">Sin desarrollo cargado.</p>'}
${diagCIE?`<p><strong>Encuadre diagnóstico:</strong></p><p style="white-space:pre-wrap;">${escapeHtml(diagCIE)}</p>`:''}
${!cuerpoEditado && d.indicaciones?`<p style="margin-top:10px;white-space:pre-wrap;"><strong>Indicaciones:</strong> ${escapeHtml(d.indicaciones)}</p>`:''}
${casoControl?.excepcion_geo ? '' : constanciaGeo}

<div class="bloque-firmas">
  <div class="firma-tit">Firma y sello del profesional actuante</div>
  <div class="firmas-row">
    ${firmasHtml}
  </div>
</div>

<div class="hash">Cód. verificación: ${escapeHtml(d.numero)}-${Buffer.from(d.numero+d.paciente+d.creado_en).toString('base64').substring(0,28)}</div>
<div class="wm">MEDGRUP Servicio Médico Laboral · Documento oficial · ${escapeHtml(d.numero)} · medgruplaboral.com.ar</div>
<script>window.onload=function(){window.print();}</script>
</body></html>`;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return await sendDocument(req, res, htmlAuditoria, 'informe-'+req.params.id+'.pdf');
    }

    const html = `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"/>
<title>Informe ${escapeHtml(d.numero)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:Arial,Helvetica,sans-serif;color:#1a1916;background:white;padding:38px 46px;font-size:12.5px;line-height:1.7;}
.header{display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:14px;border-bottom:2px solid #3a6ea8;margin-bottom:6px;}
.logo-img{height:40px;width:auto;object-fit:contain;}
.doc-ref{text-align:right;font-size:10.5px;color:#5a5750;line-height:1.7;}
.doc-numero{font-family:'DejaVu Sans Mono',monospace;font-size:12.5px;font-weight:600;color:#3a6ea8;}
.titulo-doc{margin:12px 0 4px;text-align:center;}
.titulo-doc h1{font-size:14px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:#1a1916;}
.titulo-doc .subtitulo{font-size:11px;color:#5a5750;text-transform:uppercase;letter-spacing:0.3px;margin-top:2px;}
.destinatario{background:#f4f7fb;border-left:3px solid #3a6ea8;padding:8px 12px;margin:10px 0 16px;font-size:11.5px;}
.destinatario strong{color:#2a5080;}
h2{font-size:12px;font-weight:700;color:white;background:#3a6ea8;padding:5px 10px;margin:16px 0 8px;letter-spacing:0.3px;text-transform:uppercase;}
p{margin-bottom:8px;text-align:justify;}
ul{margin:4px 0 8px 18px;}
li{margin-bottom:5px;}
.bullet-item{display:flex;gap:6px;margin-bottom:5px;font-size:12.5px;}
.bullet-item::before{content:"●";color:#3a6ea8;flex-shrink:0;}
.firmas-row{display:flex;gap:30px;flex-wrap:wrap;margin-top:40px;padding-top:16px;border-top:1.5px solid #e8e4de;}
.firma-item{text-align:center;flex:1;min-width:160px;break-inside:avoid;page-break-inside:avoid;}
.firma-linea{width:160px;border-bottom:1.5px solid #1a1916;margin:0 auto 6px;height:28px;}
.firma-nombre{font-size:11.5px;font-weight:700;}
.firma-esp{font-size:10px;color:#5a5750;}
.firma-mat{font-size:9.5px;color:#9a9790;font-family:'DejaVu Sans Mono',monospace;}
.hash{margin-top:20px;text-align:right;font-size:8px;color:#9a9790;font-family:'DejaVu Sans Mono',monospace;}
.wm{margin-top:12px;text-align:center;font-size:9px;color:#c8c4be;font-family:'DejaVu Sans Mono',monospace;border-top:1px solid #eee;padding-top:8px;}
@media print{body{padding:20px 28px;}h2{-webkit-print-color-adjust:exact;print-color-adjust:exact;}}
</style></head><body>

<div class="header">
  <div style="display:flex;align-items:center;gap:11px;">
    <img src="/logo.png" alt="MEDGRUP" class="logo-img"/>
    <div>
      <div style="font-size:17px;font-weight:700;color:#3a6ea8;letter-spacing:-0.3px;">MEDGRUP</div>
      <div style="font-size:9px;color:#c0365a;letter-spacing:1.2px;text-transform:uppercase;font-family:'DejaVu Sans Mono',monospace;">Servicio Médico Laboral Integral</div>
    </div>
  </div>
  <div style="display:flex;align-items:flex-start;gap:12px;">
    <div class="doc-ref">
      <div class="doc-numero">${escapeHtml(d.numero)}</div>
      <div>Tierra del Fuego, ${fechaEmision}</div>
      <div style="margin-top:2px;">RESERVADO Y CONFIDENCIAL</div>
    </div>
    ${qrVerificacion ? `<div style="text-align:center;flex-shrink:0;"><img src="${qrVerificacion}" alt="QR de verificación" style="width:56px;height:56px;"/><div style="font-size:6.5px;color:#9a9790;font-family:'DejaVu Sans Mono',monospace;margin-top:2px;">Verificar</div></div>` : ''}
  </div>
</div>

${textoEditado ? bloqueTextoEditado(textoEditado) : `<div class="titulo-doc">
  <h1>Informe de Evaluación${turnoInfo?.tipo ? ' — ' + turnoInfo.tipo : ''}</h1>
  <div class="subtitulo">Medicina del Trabajo</div>
</div>

<div class="destinatario">
  <strong>A:</strong> Dirección de Recursos Humanos – ${escapeHtml(d.empresa||'—')}<br/>
  <strong>REFERENCIA:</strong> ${tipoConsulta} – ${escapeHtml(d.paciente)}<br/>
  <strong>FECHA DE EMISIÓN:</strong> ${fechaEmision.toUpperCase()}
</div>

<h2>${romano(n())}. Datos personales del evaluado</h2>
<div style="padding:4px 0;">
  <div class="bullet-item">Apellidos y Nombres: <strong>${apellidoNombre}</strong></div>
  <div class="bullet-item">Documento Nacional de Identidad: DNI ${escapeHtml(d.paciente_dni||'—')}</div>
  ${fechaNac!=='—'?`<div class="bullet-item">Fecha de Nacimiento: ${fechaNac}</div>`:''}
  ${lugarNac!=='—'?`<div class="bullet-item">Lugar de Nacimiento: ${lugarNac}</div>`:''}
  ${estadoCivil!=='—'?`<div class="bullet-item">Estado Civil: ${estadoCivil}</div>`:''}
  ${estudios!=='—'?`<div class="bullet-item">Estudios cursados: ${estudios}</div>`:''}
  <div class="bullet-item">Empresa: ${escapeHtml(d.empresa||'—')}</div>
  ${puesto!=='—'?`<div class="bullet-item">Puesto de Trabajo: ${puesto}</div>`:''}
  ${antiguedad!=='—'?`<div class="bullet-item">Antigüedad: ${antiguedad}</div>`:''}
  ${d.obra_social?`<div class="bullet-item">Obra Social: ${escapeHtml(d.obra_social)}</div>`:''}
</div>
${sitLicencia!=='—'?`<p style="font-weight:600;margin-bottom:4px;">Situación de Licencia:</p><p style="white-space:pre-wrap;">${escapeHtml(sitLicencia)}</p>`:''}

${metodologia?`<h2>${romano(n())}. Metodología adoptada</h2><p style="white-space:pre-wrap;">${escapeHtml(metodologia)}</p>${integrantesHtml ? `<ul>${integrantesHtml}</ul>` : ''}`:''}

${d.antecedentes?`<h2>${romano(n())}. Antecedentes médicos y clínicos generales</h2><p style="white-space:pre-wrap;">${escapeHtml(d.antecedentes)}</p>`:''}

${(d.hallazgos && !d.sin_semiologico)?`<h2>${romano(n())}. Examen semiológico (estado actual)</h2><p style="white-space:pre-wrap;">${escapeHtml(d.hallazgos)}</p>`:''}

${analisis?`<h2>${romano(n())}. Análisis médico-legal de la documentación</h2><p style="white-space:pre-wrap;">${escapeHtml(analisis)}</p>`:''}

<h2>${romano(n())}. Conclusiones médico-legales</h2>
${d.conclusion?`<p style="white-space:pre-wrap;">${escapeHtml(d.conclusion)}</p>`:''}
${diagCIE?`<p><strong>Encuadre diagnóstico:</strong></p><p style="white-space:pre-wrap;">${escapeHtml(diagCIE)}</p>`:''}

${d.indicaciones?`<p style="margin-top:10px;white-space:pre-wrap;"><strong>Indicaciones:</strong> ${escapeHtml(d.indicaciones)}</p>`:''}

<p style="margin-top:14px;font-style:italic;font-size:12px;">Es todo cuanto puedo afirmar en base al saber médico-legal y mi leal saber y entender.</p>

`}
<div class="firmas-row">
  ${firmasHtml}
</div>

<div class="hash">Cód. verificación: ${escapeHtml(d.numero)}-${Buffer.from(d.numero+d.paciente+d.creado_en).toString('base64').substring(0,28)}</div>
${trazaFirmasHtml}
<div class="wm">MEDGRUP Servicio Médico Laboral · Documento oficial · ${escapeHtml(d.numero)} · medgruplaboral.com.ar</div>
<script>window.onload=function(){window.print();}</script>
</body></html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    await sendDocument(req, res, html, 'informe-'+req.params.id+'.pdf');
  } catch (err) { fallo(res, err); }
});

// ===== ACTA =====
app.get('/api/turnos/:id/acta', authMedgrupOEmpresa, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM turnos WHERE id=$1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'No encontrado' });
    if (!(await turnoVisiblePara(req.params.id, req))) return res.status(403).json({ error: 'No tenés acceso a esta acta' });
    const t = r.rows[0];
    const eventos = (await pool.query('SELECT * FROM eventos_turno WHERE turno_id=$1 ORDER BY creado_en ASC', [req.params.id])).rows;
    const medicosTurno = (await pool.query('SELECT medico_nombre FROM turno_medicos WHERE turno_id=$1 ORDER BY medico_nombre', [req.params.id])).rows.map(x=>x.medico_nombre);
    const firmasActa = (await pool.query('SELECT * FROM firmas_acta WHERE turno_id=$1', [req.params.id])).rows;
    // La fecha del turno es un DATE sin hora: si se la convierte a zona horaria argentina
    // (servidor en UTC) cae en el día anterior, así que se formatea desde sus componentes.
    const fechaISO = t.fecha instanceof Date
      ? `${t.fecha.getFullYear()}-${String(t.fecha.getMonth()+1).padStart(2,'0')}-${String(t.fecha.getDate()).padStart(2,'0')}`
      : String(t.fecha).split('T')[0];
    const fecha = new Date(fechaISO + 'T12:00:00Z').toLocaleDateString('es-AR', { day:'2-digit',month:'long',year:'numeric',timeZone:'UTC' });
    const fechaEmision = new Date().toLocaleDateString('es-AR', { day:'2-digit',month:'long',year:'numeric',timeZone:'America/Argentina/Buenos_Aires' });
    // Especialidad y matrícula salen del perfil del médico, así figuran al pie desde el
    // principio y no recién cuando firma.
    const perfilesMedicos = medicosTurno.length
      ? (await pool.query('SELECT nombre, matricula, especialidad FROM medicos WHERE nombre = ANY($1::text[])', [medicosTurno])).rows
      : [];
    const perfilDeMedico = nombre => perfilesMedicos.find(p => p.nombre === nombre) || {};
    const firmasActaHtml = medicosTurno.map(nombreMedico => {
      const f = firmasActa.find(x => !x.es_paciente && x.medico_nombre === nombreMedico);
      const perfil = perfilDeMedico(nombreMedico);
      // Matrícula y especialidad se copian solas del perfil al firmar: si en ese momento el
      // perfil no se encontraba quedó el valor por defecto, así que manda el perfil actual.
      const especialidad = perfil.especialidad || (f && f.especialidad) || 'Medicina Laboral';
      const matricula = perfil.matricula || (f && f.matricula) || '';
      const firmaImg = f
        ? `<img src="data:image/png;base64,${escapeHtml(f.firma_base64)}" alt="firma" style="max-width:150px;max-height:46px;object-fit:contain;margin-bottom:2px;"/>`
        : `<div class="firma-linea"></div>`;
      // Mismo criterio que en el informe: si la matrícula ya trae el prefijo, no se repite
      const rotulo = !matricula ? '' : (/^(MN|MP|M\.N|M\.P)/i.test(String(matricula).trim()) ? matricula : 'MN/MP ' + matricula);
      return `<div class="firma-item">${firmaImg}<div class="firma-nombre">${escapeHtml(nombreMedico)}</div><div class="firma-esp">${escapeHtml(especialidad)}</div><div class="firma-mat">${escapeHtml(rotulo)}</div>${f?'':'<div class="firma-esp" style="color:#c8a800;margin-top:2px;">Firma pendiente</div>'}</div>`;
    }).join('') + ((t.paciente_presencial || firmasActa.some(f=>f.es_paciente)) && t.firma_paciente !== false ? (() => {
      const fp = firmasActa.find(x => x.es_paciente);
      const firmaImg = fp
        ? `<img src="data:image/png;base64,${fp.firma_base64}" alt="firma" style="max-width:150px;max-height:46px;object-fit:contain;margin-bottom:2px;"/>`
        : `<div class="firma-linea"></div>`;
      return `<div class="firma-item">${firmaImg}<div class="firma-nombre">${escapeHtml(t.paciente)}</div>${fp?'<div class="firma-esp">Paciente evaluado/a</div>':'<div class="firma-esp" style="color:#c8a800;">Firma pendiente</div>'}</div>`;
    })() : '');
    // ===== ACTA DE INASISTENCIA (controles domiciliarios) =====
    // Si el trabajador nunca entró al control, el acta no puede decir que se realizó una
    // evaluación: sería afirmar un hecho que no ocurrió. Lo que la empresa necesita en ese
    // caso es la constancia de que se lo citó y no compareció, con el registro que lo prueba.
    const casoActaReal = (await pool.query('SELECT * FROM casos_ausentismo WHERE turno_id=$1 LIMIT 1', [req.params.id])).rows[0] || null;
    const esControlAusentismo = !!casoActaReal || /control\s+de\s+(ausentismo|licencia)/i.test(t.tipo || '');
    // Algunos controles antiguos se crearon como turno común y no tienen fila en
    // casos_ausentismo. Si no hay ingreso de la paciente, igualmente deben emitir el acta
    // de inasistencia; usamos un contexto mínimo para conservar sus links y horarios.
    const casoActa = casoActaReal || (esControlAusentismo ? { id: null, radio_metros: RADIO_POR_DEFECTO, domicilio: null, control_iniciado_en: null } : null);
    // La verificación aceptada se usa en los dos caminos del acta: si no la hay es una
    // inasistencia, y si la hay es lo que prueba que el control remoto fue en el domicilio.
    let verificacionActa = null;
    if (casoActa) {
      const intentos = casoActa.id
        ? (await pool.query(`SELECT * FROM ingresos_ubicacion WHERE caso_id=$1 ORDER BY creado_en ASC`, [casoActa.id])).rows
        : [];
      const aceptados = intentos.filter(i => i.resultado === 'aceptado');
      verificacionActa = aceptados[aceptados.length - 1] || null;
      const ingreso = aceptados.length > 0 || intentos.some(i => i.resultado === "excepcion_geo");
      const sePresento = eventos.some(e => e.tipo === 'union_paciente');

      const evidencia = controlEvidence(t, casoActaReal, eventos);
      if (!sePresento && evidencia.resultado === 'pendiente') return res.status(409).json({error:'El control aún no tiene un cierre registrado. Finalizalo antes de emitir el acta.'});
      if (evidencia.resultado === 'inasistencia') {
        const radioActa = casoActa.radio_metros || RADIO_POR_DEFECTO;
        const hs = f => new Date(f).toLocaleTimeString('es-AR', { hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,timeZone:ZONA_ARG });
        // Un control sorpresa no tiene "hora citada": tiene la hora en que se lo inició. Si el
        // control sí estaba pactado, se cae a la hora del turno, que ahí sí es la que se avisó.
        const inicioActa = casoActa.control_iniciado_en ? new Date(casoActa.control_iniciado_en) : null;
        const horaActa = inicioActa
          ? inicioActa.toLocaleTimeString('es-AR', { hour:'2-digit',minute:'2-digit',hour12:false,timeZone:ZONA_ARG })
          : (t.hora || '');
        const etiquetaHora = inicioActa ? 'Control iniciado a las' : 'Hora citada';
        const esperaTexto = evidencia.esperaTexto;
        const esperaDetalle = evidencia.desde && evidencia.hasta
          ? 'Desde las ' + hs(evidencia.desde) + ' hasta las ' + hs(evidencia.hasta) + ' hs. Tiempo transcurrido entre el primer ingreso médico registrado y el cierre: ' + esperaTexto + '.'
          : 'No se dispone de ambos horarios para calcular la espera real.';
        // Cada rechazo se explica en castellano: "fuera_de_rango" no le dice nada a nadie
        const motivoIntento = i => ({
          fuera_de_rango:            `Rechazado — a ${Math.round(i.distancia_metros)} m del domicilio informado (máximo admitido: ${radioActa} m)`,
          sin_ubicacion:             'Rechazado — no se obtuvo la ubicación del dispositivo',
          precision_baja:            `Rechazado — señal de ubicación insuficiente (margen de ${Math.round(i.precision_metros)} m)`,
          domicilio_sin_coordenadas: 'Rechazado — el domicilio no tenía coordenadas cargadas',
          sin_entrevista:            'Intento previo a la programación de la entrevista',
          caso_cerrado:              'Intento sobre un caso ya cerrado'
        })[i.resultado] || i.resultado;

        const intentosHtml = intentos.length
          ? intentos.map(i => `<div class="ev-row"><div class="ev-hora">${hs(i.creado_en)}</div><div class="ev-icon">✕</div><div class="ev-desc">${motivoIntento(i)}</div></div>`).join('')
          : `<div style="color:#9a9790;font-size:12.5px;padding:12px 0;">No se registró ningún intento de ingreso al control.</div>`;

        const tipoActa = t.tipo || 'Control de ausentismo';
        const htmlInasistencia = `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"/><title>Acta de inasistencia - ${escapeHtml(t.paciente)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0;}body{font-family:Arial,Helvetica,sans-serif;color:#1a1916;background:white;padding:46px 52px;font-size:13px;line-height:1.7;}
.header{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;padding-bottom:16px;border-bottom:2px solid #3a6ea8;margin-bottom:18px;}
.logo-img{height:42px;width:auto;object-fit:contain;}h1{font-size:17px;font-weight:700;margin-bottom:6px;}
.subt{font-size:11px;color:#5a5750;margin-bottom:18px;}p{text-align:justify;margin-bottom:10px;}
.datos-box{background:#f4f7fb;border:1px solid #e6edf5;border-radius:9px;padding:12px 15px;margin:14px 0 20px;display:grid;grid-template-columns:1fr 1fr;gap:7px 18px;break-inside:avoid;page-break-inside:avoid;}
.dato-label{color:#9a9790;font-family:'DejaVu Sans Mono',monospace;font-size:9.5px;text-transform:uppercase;letter-spacing:0.5px;}.dato-value{font-weight:600;}
h2{font-size:12.5px;font-weight:700;color:#2a5080;margin:18px 0 10px;}
.ev-row{display:flex;align-items:center;gap:14px;padding:10px 14px;border-bottom:1px solid #ecebe7;}.ev-row:last-child{border-bottom:none;}
.ev-hora{font-family:'DejaVu Sans Mono',monospace;font-size:11.5px;color:#3a6ea8;font-weight:500;width:64px;flex-shrink:0;}
.ev-icon{width:22px;height:22px;border-radius:50%;background:#faedf1;color:#c0365a;display:flex;align-items:center;justify-content:center;font-size:11px;flex-shrink:0;}
.ev-desc{font-size:12.5px;}
.eventos-box{border:1px solid #e8e4de;border-radius:9px;overflow:hidden;}
.verif{margin-top:24px;background:#faedf1;border:1px solid #f0b8c8;border-radius:9px;padding:11px 15px;font-size:11px;color:#9a2847;break-inside:avoid;page-break-inside:avoid;}
.firmas-row{display:flex;gap:30px;flex-wrap:wrap;margin-top:34px;padding-top:16px;border-top:1.5px solid #e8e4de;}
.firma-item{text-align:center;flex:1;min-width:160px;break-inside:avoid;page-break-inside:avoid;}
.firma-linea{width:160px;border-bottom:1.5px solid #1a1916;margin:0 auto 6px;height:28px;}
.firma-nombre{font-size:11.5px;font-weight:700;}
.firma-esp{font-size:10px;color:#5a5750;}
.firma-mat{font-size:9.5px;color:#9a9790;font-family:'DejaVu Sans Mono',monospace;}
.wm{margin-top:28px;text-align:center;font-size:9px;color:#c8c4be;font-family:'DejaVu Sans Mono',monospace;}
@media print{body{padding:26px 32px;}}</style></head><body>
<div class="header">
  <div style="display:flex;align-items:center;gap:11px;">
    <img src="/logo.png" alt="MEDGRUP" class="logo-img"/>
    <div><div style="font-size:18px;font-weight:700;color:#3a6ea8;">MEDGRUP</div><div style="font-size:9.5px;color:#c0365a;letter-spacing:1.2px;text-transform:uppercase;font-family:'DejaVu Sans Mono',monospace;">Salud Ocupacional, Seguridad e Higiene del Trabajo</div></div>
  </div>
  <div style="text-align:right;font-size:10.5px;color:#5a5750;">Tierra del Fuego<br>${fechaEmision}</div>
</div>
<h1>Acta de Inasistencia — ${escapeHtml(tipoActa)}</h1>
<div class="subt">Constancia de no comparecencia al control domiciliario</div>
<p>Se deja constancia de que en el día de la fecha se ${inicioActa?'inició':'citó'}, a solicitud de <strong>${escapeHtml(t.empresa||'—')}</strong>, un <strong>${tipoActa.toLowerCase()}</strong> de carácter domiciliario respecto del/de la Sr./Sra. <strong>${escapeHtml(t.paciente)}</strong>${horaActa?`, ${inicioActa?'a las':'a realizarse a las'} ${escapeHtml(horaActa)} hs`:''}, mediante videollamada a través de la plataforma MEDGRUP, y que el/la trabajador/a <strong>no compareció al mismo</strong>.</p>
<p>El ingreso al control requiere que el/la trabajador/a confirme su ubicación desde su propio dispositivo y que ésta se corresponda con el domicilio informado por la empresa. A continuación se detalla el registro de intentos de ingreso obrante en el sistema.</p>
<div class="datos-box">
  <div><div class="dato-label">Trabajador/a</div><div class="dato-value">${escapeHtml(t.paciente)}</div></div>
  <div><div class="dato-label">Empresa</div><div class="dato-value">${escapeHtml(t.empresa||'—')}</div></div>
  <div><div class="dato-label">Fecha del control</div><div class="dato-value">${fecha}</div></div>
  <div><div class="dato-label">${etiquetaHora}</div><div class="dato-value">${horaActa||'—'} hs</div></div>
  <div><div class="dato-label">Domicilio informado</div><div class="dato-value">${escapeHtml(casoActa.domicilio||'—')}</div></div>
  <div><div class="dato-label">Radio admitido</div><div class="dato-value">${radioActa} m</div></div>
  <div><div class="dato-label">Tiempo de espera</div><div class="dato-value">${esperaTexto}</div></div>
</div>
<p>${esperaDetalle} Tolerancia prevista: 20 minutos. No se registró el ingreso del/de la trabajador/a.</p>
<h2>Registro de intentos de ingreso</h2>
<div class="eventos-box">${intentosHtml}</div>
${firmasActaHtml ? `<div class="firmas-row">${firmasActaHtml}</div>` : ''}
<div class="verif">Este documento certifica la inasistencia mediante el registro automático de intentos de ingreso del sistema MEDGRUP, generado por la plataforma sin intervención manual.</div>
<div class="wm">MEDGRUP Servicio Médico Laboral · Acta de inasistencia · ${t.id}</div>
<script>window.onload=function(){window.print();}</script></body></html>`;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return await sendDocument(req, res, htmlInasistencia, 'acta-'+req.params.id+'.pdf');
      }
    }

    const esDeclaracionJurada = t.paciente_presencial === true;
    const tipoLabel = { inicio_medico:'Inicio de videoconsulta', union_medico:'Médico se incorporó a la consulta', union_paciente:'Paciente se incorporó a la consulta', fin_consulta:'Finalización de la consulta' };
    const tipoIcon = { inicio_medico:'▶', union_medico:'＋', union_paciente:'＋', fin_consulta:'■' };
    const eventosHtml = eventos.length ? eventos.map(e => {
      const hora = new Date(e.creado_en).toLocaleTimeString('es-AR', { hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,timeZone:'America/Argentina/Buenos_Aires' });
      return `<div class="ev-row"><div class="ev-hora">${hora}</div><div class="ev-icon">${tipoIcon[e.tipo]||'•'}</div><div class="ev-desc"><strong>${tipoLabel[e.tipo]||e.tipo}</strong>${e.participante?' — '+e.participante:''}</div></div>`;
    }).join('') : `<div style="color:#9a9790;font-size:12.5px;padding:12px 0;">Sin eventos de asistencia registrados.</div>`;

    const subtitulo = esDeclaracionJurada
      ? 'Declaración jurada de asistencia'
      : 'Constancia de asistencia mediante registro de eventos de la videoconsulta';
    // Caso mixto: la paciente estuvo presente pero al menos un profesional participó por videollamada.
    const comparecencia = t.modalidad === 'presencial'
      ? 'quien compareció físicamente ante los profesionales intervinientes'
      : 'quien compareció físicamente en el lugar de la evaluación, habiendo participado los profesionales intervinientes en forma presencial y/o remota mediante videoconferencia por la plataforma MEDGRUP';
    // Si el acta la suscriben solo los profesionales, el texto no puede seguir diciendo que
    // la firma de la evaluada consta al pie: sería afirmar algo que el documento no muestra.
    const firmaDeLaPaciente = esDeclaracionJurada && t.firma_paciente !== false;
    const cierreIntro = firmaDeLaPaciente
      ? 'cuya identidad y firma constan al pie del presente documento.'
      : 'quedando la presente suscripta por los profesionales actuantes, cuya identidad y firma constan al pie del presente documento.';
    const introParrafo = esDeclaracionJurada
      ? `Se deja constancia, en carácter de declaración jurada, de que en el día de la fecha se realizó, a solicitud de <strong>${escapeHtml(t.empresa||'—')}</strong>, una evaluación médica correspondiente a la categoría <strong>${t.tipo||'Consulta médica'}</strong>. El/la evaluado/a fue el/la Sr./Sra. <strong>${escapeHtml(t.paciente)}</strong>, ${comparecencia}, ${cierreIntro}`
      : `Se deja constancia de que en el día de la fecha se realizó, a solicitud de <strong>${escapeHtml(t.empresa||'—')}</strong>, una evaluación médica en modalidad de telemedicina a través de la plataforma MEDGRUP, correspondiente a la categoría <strong>${t.tipo||'Consulta médica'}</strong>. El/la evaluado/a fue el/la Sr./Sra. <strong>${escapeHtml(t.paciente)}</strong>.`;
    const seccionEventosHtml = esDeclaracionJurada ? '' : `<h2>Registro cronológico de asistencia</h2><div class="eventos-box">${eventosHtml}</div>`;

    // En un control domiciliario la asistencia sola no alcanza: lo que hay que poder afirmar
    // es que la persona estaba en su casa. Esta sección se emite solo si el registro lo
    // respalda —una verificación aceptada—, nunca por el hecho de que el caso exista.
    const seccionGeoHtml = verificacionActa ? (() => {
      const radioActa2 = casoActa.radio_metros || RADIO_POR_DEFECTO;
      const horaVerif = new Date(verificacionActa.creado_en).toLocaleTimeString('es-AR', { hour:'2-digit',minute:'2-digit',hour12:false,timeZone:ZONA_ARG });
      return `<h2>Verificación de domicilio por geolocalización</h2>
<div class="datos-box">
  <div><div class="dato-label">Domicilio informado</div><div class="dato-value">${escapeHtml(casoActa.domicilio||'—')}</div></div>
  <div><div class="dato-label">Hora de la verificación</div><div class="dato-value">${horaVerif} hs</div></div>
  <div><div class="dato-label">Distancia al domicilio</div><div class="dato-value">${Math.round(verificacionActa.distancia_metros)} m</div></div>
  <div><div class="dato-label">Radio admitido</div><div class="dato-value">${radioActa2} m</div></div>
</div>
<p>El ingreso a la videollamada estuvo condicionado a la verificación de geolocalización del dispositivo del/de la trabajador/a: la plataforma entrega el acceso únicamente si la posición reportada se corresponde con el domicilio informado por la empresa. En el presente caso el sistema constató, a las ${horaVerif} hs, una posición a <strong>${Math.round(verificacionActa.distancia_metros)} metros</strong> del domicilio informado, dentro del radio admitido de ${radioActa2} metros, quedando acreditado que <strong>el/la trabajador/a se encontraba en su domicilio</strong> al momento de la evaluación.</p>
<p>La verificación fue generada automáticamente por la plataforma, sin intervención manual, y tanto ella como la totalidad de los intentos de ingreso quedan asentados en el sistema. En razón de ello, la presente acta reviste carácter fidedigno en cuanto a la realización del control, su fecha y hora, y el lugar en que se encontraba la persona evaluada, no obstante haberse desarrollado en modalidad remota.</p>`;
    })() : '';
    const verifTexto = esDeclaracionJurada
      ? `Este documento certifica la asistencia en carácter de declaración jurada, suscripta mediante firma digital por los profesionales intervinientes${firmaDeLaPaciente?' y por la persona evaluada':''}.`
      : 'Este documento certifica la asistencia mediante el registro automático de eventos del sistema MEDGRUP, generado por la plataforma sin intervención manual.';

    const html = `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"/><title>Acta - ${escapeHtml(t.paciente)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0;}body{font-family:Arial,Helvetica,sans-serif;color:#1a1916;background:white;padding:46px 52px;font-size:13px;line-height:1.7;}
.header{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;padding-bottom:16px;border-bottom:2px solid #3a6ea8;margin-bottom:18px;}
.logo-img{height:42px;width:auto;object-fit:contain;}h1{font-size:17px;font-weight:700;margin-bottom:6px;}
.subt{font-size:11px;color:#5a5750;margin-bottom:18px;}p{text-align:justify;margin-bottom:10px;}
.datos-box{background:#f4f7fb;border:1px solid #e6edf5;border-radius:9px;padding:12px 15px;margin:14px 0 20px;display:grid;grid-template-columns:1fr 1fr;gap:7px 18px;break-inside:avoid;page-break-inside:avoid;}
.dato-label{color:#9a9790;font-family:'DejaVu Sans Mono',monospace;font-size:9.5px;text-transform:uppercase;letter-spacing:0.5px;}.dato-value{font-weight:600;}
h2{font-size:12.5px;font-weight:700;color:#2a5080;margin:18px 0 10px;}
.ev-row{display:flex;align-items:center;gap:14px;padding:10px 14px;border-bottom:1px solid #ecebe7;}.ev-row:last-child{border-bottom:none;}
.ev-hora{font-family:'DejaVu Sans Mono',monospace;font-size:11.5px;color:#3a6ea8;font-weight:500;width:64px;flex-shrink:0;}
.ev-icon{width:22px;height:22px;border-radius:50%;background:#e8f0f8;color:#3a6ea8;display:flex;align-items:center;justify-content:center;font-size:11px;flex-shrink:0;}
.ev-desc{font-size:12.5px;}
.eventos-box{border:1px solid #e8e4de;border-radius:9px;overflow:hidden;}
.verif{margin-top:24px;background:#faedf1;border:1px solid #f0b8c8;border-radius:9px;padding:11px 15px;font-size:11px;color:#9a2847;break-inside:avoid;page-break-inside:avoid;}
.firmas-row{display:flex;gap:30px;flex-wrap:wrap;margin-top:34px;padding-top:16px;border-top:1.5px solid #e8e4de;}
.firma-item{text-align:center;flex:1;min-width:160px;break-inside:avoid;page-break-inside:avoid;}
.firma-linea{width:160px;border-bottom:1.5px solid #1a1916;margin:0 auto 6px;height:28px;}
.firma-nombre{font-size:11.5px;font-weight:700;}
.firma-esp{font-size:10px;color:#5a5750;}
.firma-mat{font-size:9.5px;color:#9a9790;font-family:'DejaVu Sans Mono',monospace;}
.wm{margin-top:28px;text-align:center;font-size:9px;color:#c8c4be;font-family:'DejaVu Sans Mono',monospace;}
@media print{body{padding:26px 32px;}}</style></head><body>
<div class="header">
  <div style="display:flex;align-items:center;gap:11px;">
    <img src="/logo.png" alt="MEDGRUP" class="logo-img"/>
    <div><div style="font-size:18px;font-weight:700;color:#3a6ea8;">MEDGRUP</div><div style="font-size:9.5px;color:#c0365a;letter-spacing:1.2px;text-transform:uppercase;font-family:'DejaVu Sans Mono',monospace;">Salud Ocupacional, Seguridad e Higiene del Trabajo</div></div>
  </div>
  <div style="text-align:right;font-size:10.5px;color:#5a5750;">Tierra del Fuego<br>${fechaEmision}</div>
</div>
<h1>Acta de Asistencia — ${t.tipo||'Consulta Médica'}</h1>
<div class="subt">${subtitulo}</div>
<p>${introParrafo}</p>
<div class="datos-box">
  <div><div class="dato-label">Paciente</div><div class="dato-value">${escapeHtml(t.paciente)}</div></div>
  <div><div class="dato-label">Empresa</div><div class="dato-value">${escapeHtml(t.empresa||'—')}</div></div>
  <div><div class="dato-label">Fecha del turno</div><div class="dato-value">${fecha}</div></div>
  <div><div class="dato-label">Tipo de consulta</div><div class="dato-value">${t.tipo||'—'}${t.modalidad==='presencial'?' (Presencial)':(t.paciente_presencial?' (Paciente presente)':'')}</div></div>
</div>
${seccionEventosHtml}
${casoActa?.excepcion_geo ? `<p><strong>Domicilio informado:</strong> ${String(casoActa.domicilio || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}</p>` : seccionGeoHtml}
${firmasActaHtml ? `<div class="firmas-row">${firmasActaHtml}</div>` : ''}
<div class="verif">${verifTexto}</div>
<div class="wm">MEDGRUP Servicio Médico Laboral · Acta de asistencia · ${t.id}</div>
<script>window.onload=function(){window.print();}</script></body></html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    await sendDocument(req, res, html, 'acta-'+req.params.id+'.pdf');
  } catch (err) { fallo(res, err); }
});

// ===== WEBHOOK DAILY =====
// El "se unió el paciente" de este webhook es lo que el acta afirma como asistencia, así que
// solo se acepta si viene de Daily: con su firma (HMAC con el secreto que le configuramos al
// arrancar) o, si la firma no valida, confirmando con Daily que esa persona está en la sala.
// Antes cualquiera podía mandar un aviso falso y convertir una inasistencia en asistencia.
let secretoWebhookDaily = null;

function firmaDailyValida(req) {
  const ts = req.headers['x-webhook-timestamp'], firma = req.headers['x-webhook-signature'];
  if (!secretoWebhookDaily || !ts || !firma) return false;
  // Un aviso viejo reenviado no sirve
  const seg = Number(ts) > 1e12 ? Number(ts) / 1000 : Number(ts);
  if (!Number.isFinite(seg) || Math.abs(Date.now() / 1000 - seg) > 10 * 60) return false;
  const esperada = crypto.createHmac('sha256', Buffer.from(secretoWebhookDaily, 'base64'))
    .update(`${ts}.${req.cuerpoCrudo ?? JSON.stringify(req.body)}`).digest('base64');
  const a = Buffer.from(esperada), b = Buffer.from(String(firma));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function presenteEnSalaDaily(sala, nombre) {
  if (!DAILY_API_KEY) return false;
  const normal = x => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  // La presencia puede tardar unos segundos en reflejar a quien recién entró
  for (let intento = 0; intento < 3; intento++) {
    try {
      const r = await fetch(`https://api.daily.co/v1/rooms/${encodeURIComponent(sala)}/presence`,
        { headers: { 'Authorization': `Bearer ${DAILY_API_KEY}` } });
      if (r.ok) {
        const d = await r.json();
        const participant=(d.data || []).find(p => normal(p.userName || p.user_name) === normal(nombre));
        if (participant) return participant;
      }
    } catch {}
    await new Promise(ok => setTimeout(ok, 2000));
  }
  return false;
}

app.post('/api/webhooks/daily', async (req, res) => {
  try {
    const { type, payload={} } = req.body;
    const sala = payload.room||payload.room_name||'';
    const nombreRaw = payload.user_name||payload.userName||'Participante';
    const nombre = decodeURIComponent(nombreRaw).replace(/\+/g,' ').trim();

    if (type==='participant.joined' && sala) {
      const datos = firmaDailyValida(req) ? payload : await presenteEnSalaDaily(sala,nombre);
      if (!datos) {
        console.warn(`Webhook Daily descartado: sin firma válida y ${nombre} no figura en la sala ${sala}`);
        return res.json({ ok: true });
      }
      const t = await pool.query('SELECT id,paciente FROM turnos WHERE sala=$1 LIMIT 1', [sala]);
      if (t.rows.length) {
        const turnoId = t.rows[0].id;
        const normal = x => String(x||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
        const medicos = (await pool.query('SELECT medico_nombre FROM turno_medicos WHERE turno_id=$1',[turnoId])).rows;
        const userId = String(datos.user_id || datos.userId || '');
        const esMedico = datos.owner === true || userId.startsWith('medico:') || medicos.some(m => normal(m.medico_nombre) === normal(nombre));
        const esPaciente = !esMedico && !userId.startsWith('invitado:') && (userId.startsWith('paciente:') || normal(nombre) === normal(t.rows[0].paciente));
        const tipo = esMedico ? 'union_medico' : esPaciente ? 'union_paciente' : 'union_invitado';
        await insertEvent(pool,turnoId,tipo,nombre);
      }
    }
    res.json({ ok: true });
  } catch (err) { res.json({ ok: true }); }
});

async function registrarWebhookDaily() {
  if (!DAILY_API_KEY) return;
  try {
    const baseUrl = process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : 'https://medgruplaboral-production.up.railway.app';
    const webhookUrl = `${baseUrl}/api/webhooks/daily`;
    // Secreto propio para firmar los avisos: se guarda en la base para que sobreviva a los
    // reinicios y se le configura a Daily en cada arranque (base64, como lo pide Daily).
    let secreto = (await pool.query(`SELECT valor FROM configuracion WHERE clave='daily_webhook_hmac'`)).rows[0]?.valor;
    if (!secreto) {
      secreto = crypto.randomBytes(32).toString('base64');
      await pool.query(`INSERT INTO configuracion (clave, valor) VALUES ('daily_webhook_hmac', $1) ON CONFLICT (clave) DO NOTHING`, [secreto]);
      secreto = (await pool.query(`SELECT valor FROM configuracion WHERE clave='daily_webhook_hmac'`)).rows[0].valor;
    }
    const cab = { 'Content-Type':'application/json', 'Authorization':`Bearer ${DAILY_API_KEY}` };
    const existing = await fetch('https://api.daily.co/v1/webhooks', { headers: cab }).then(r=>r.json()).catch(()=>({data:[]}));
    const nuestro = (Array.isArray(existing) ? existing : (existing.data||[])).find(w=>w.url===webhookUrl);
    const cuerpo = JSON.stringify({ url: webhookUrl, eventTypes: ['participant.joined'], hmac: secreto });
    const r = nuestro
      ? await fetch(`https://api.daily.co/v1/webhooks/${nuestro.uuid}`, { method:'POST', headers: cab, body: cuerpo })
      : await fetch('https://api.daily.co/v1/webhooks', { method:'POST', headers: cab, body: cuerpo });
    if (r.ok) {
      secretoWebhookDaily = secreto;
      console.log(`✓ Webhook Daily ${nuestro ? 'actualizado' : 'registrado'} con firma:`, webhookUrl);
    } else {
      // Sin secreto confirmado, cada aviso se verifica preguntándole a Daily quién está en la sala
      console.log('⚠ Webhook Daily sin firma configurada:', r.status, await r.text().catch(()=>''));
    }
  } catch (err) { console.log('⚠ Webhook Daily no registrado:', err.message); }
}

// ===== FIRMA DIGITAL DEL DOCTOR =====
app.post('/api/dictamenes/:id/firma', authMiddleware, async (req, res) => {
  try {
    const { firma_base64 } = req.body;
    if (!firma_base64) return res.status(400).json({ error: 'Falta la firma' });
    const limpia = firma_base64.replace(/^data:image\/[a-z]+;base64,/, '');
    await pool.query('UPDATE dictamenes SET firma_doctor=$1 WHERE id=$2', [limpia, req.params.id]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// ===== INFORME COMPLETO EDITADO =====
app.post('/api/dictamenes/:id/informe-completo', authMiddleware, async (req, res) => {
  const db=await pool.connect();
  try {
    const { informe_texto } = req.body;
    if (!informe_texto) return res.status(400).json({ error: 'Falta el texto' });
    await db.query('BEGIN');
    const d=(await db.query('SELECT * FROM dictamenes WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];
    if(!d){await db.query('ROLLBACK');return res.status(404).json({error:'Informe no encontrado'});}
    if(!(await puedeGestionarInformesDelTurno(d.turno_id,req.usuario))){await db.query('ROLLBACK');return res.status(403).json({error:'No estás asignado a este turno'});}
    await db.query(`INSERT INTO dictamen_revisiones(dictamen_id,contenido,firmas,editado_por)
      SELECT d.id,to_jsonb(d),COALESCE((SELECT jsonb_agg(to_jsonb(f)) FROM firmas_dictamen f WHERE f.dictamen_id=d.id),'[]'::jsonb),$2 FROM dictamenes d WHERE d.id=$1`,[d.id,req.usuario.nombre]);
    await db.query('UPDATE dictamenes SET informe_completo=$1,firma_doctor=NULL,pdf_firmado=NULL,pdf_firmado_nombre=NULL,pdf_firmado_fecha=NULL WHERE id=$2', [informe_texto, req.params.id]);
    await db.query('DELETE FROM firmas_dictamen WHERE dictamen_id=$1',[d.id]);
    await db.query('COMMIT');
    res.json({ ok: true });
  } catch (err) { await db.query('ROLLBACK');fallo(res, err); }finally{db.release();}
});

// ===== PROXY ANTHROPIC =====
app.post('/api/ia/generar-informe', authMiddleware, async (req, res) => {
  // Declarado afuera del try para poder cancelarlo en el finally pase lo que pase
  let corte = null;
  try {
    if (!ANTHROPIC_API_KEY) return res.status(500).json({ error: 'API key de IA no configurada. Agregá ANTHROPIC_API_KEY en las variables de entorno de Railway.' });
    const { system, messages, max_tokens } = req.body;

    // Sin límite de tiempo, si la IA no contesta la petición queda colgada para siempre y
    // al médico le queda el botón girando sin decirle nunca qué pasó.
    const control = new AbortController();
    corte = setTimeout(() => control.abort(), IA_TIMEOUT_MS);
    const arranque = Date.now();
    let response;
    try {
      response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: control.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: max_tokens || 8000,
          system,
          messages,
          // Pedimos la respuesta por partes: si esperamos callados a que termine, el proxy
          // de Railway corta la conexión por inactividad y devuelve un 502 que no dice nada.
          stream: true
        })
      });
    } catch (err) {
      if (err.name === 'AbortError' || control.signal.aborted) {
        console.error(`IA: sin respuesta tras ${IA_TIMEOUT_MS/1000}s`);
        return res.status(504).json({ error: `La IA no respondió en ${Math.round(IA_TIMEOUT_MS/1000)} segundos. Volvé a intentar; si sigue igual, guardá las notas y avisá.` });
      }
      throw err;
    }
    // Ojo: el reloj NO se cancela acá. Tiene que seguir corriendo durante toda la
    // transmisión, que es donde la generación realmente se puede trabar.

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      console.error(`Anthropic API error (${response.status}):`, JSON.stringify(data));
      return res.status(response.status).json({ error: data.error?.message || 'Error de la IA' });
    }

    // Le vamos pasando el informe al navegador a medida que llega, una línea JSON por vez.
    // Mientras haya bytes en camino ningún proxy corta la conexión por inactividad.
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    const enviar = obj => res.write(JSON.stringify(obj) + '\n');

    let pendiente = '', texto = '', fin = null, tokens = 0;
    try {
      for await (const trozo of response.body) {
        pendiente += trozo.toString('utf8');
        const lineas = pendiente.split('\n');
        pendiente = lineas.pop();
        for (const linea of lineas) {
          if (!linea.startsWith('data:')) continue;
          let ev; try { ev = JSON.parse(linea.slice(5).trim()); } catch { continue; }
          if (ev.type === 'content_block_delta' && ev.delta?.text) {
            texto += ev.delta.text;
            enviar({ t: ev.delta.text });
          } else if (ev.type === 'message_delta') {
            if (ev.delta?.stop_reason) fin = ev.delta.stop_reason;
            if (ev.usage?.output_tokens) tokens = ev.usage.output_tokens;
          } else if (ev.type === 'error') {
            fin = 'error';
            enviar({ error: ev.error?.message || 'Error de la IA durante la generación' });
          }
        }
      }
    } catch (err) {
      const aborto = err.name === 'AbortError' || control.signal.aborted;
      console.error('IA: se cortó la transmisión:', err.message);
      enviar({ error: aborto
        ? `La IA no terminó en ${Math.round(IA_TIMEOUT_MS/1000)} segundos. Volvé a intentar.`
        : 'Se cortó la conexión con la IA antes de terminar el informe.' });
      return res.end();
    }

    const tardo = Math.round((Date.now() - arranque) / 1000);
    if (fin === 'max_tokens') {
      console.error(`IA: respuesta cortada por max_tokens (${tardo}s)`);
      enviar({ error: 'El informe salió más largo de lo que entra en una respuesta y quedó cortado. Probá acortando las notas o generalo en dos partes.' });
    } else if (fin !== 'error') {
      console.log(`IA OK en ${tardo}s · ${tokens||'?'} tokens · ${texto.substring(0,200)}`);
      enviar({ fin: fin || 'end_turn' });
    }
    res.end();
  } catch (err) {
    console.error('Proxy IA error:', err.message);
    if (res.headersSent) { res.write(JSON.stringify({ error: err.message }) + '\n'); return res.end(); }
    fallo(res, err);
  } finally { clearTimeout(corte); }
});

app.get('/api/health', (req, res) => res.json({ ok: true, anthropic: !!ANTHROPIC_API_KEY, daily: !!DAILY_API_KEY }));

// Versión del portal: una huella de lo que descarga el navegador. El portal queda abierto
// todo el día, así que después de un despliegue cada pestaña sigue con el código viejo hasta
// que se recarga; con esto la página se da cuenta sola y avisa. Un cambio solo del servidor no
// cambia la huella y no molesta a nadie.
const VERSION_PORTAL = (() => {
  const h = crypto.createHash('sha256');
  for (const f of ['index.html', 'llamada.js', 'chat-medico.js', 'descargas.js', 'ausentismo-flow.js', 'ausentismo-flow.css', 'claude-demo.css', 'medgrup-ui.css', 'importar.js', 'empresa.html', 'claude-portal.css', 'ingreso.html', 'ingreso.css', 'ingreso.js', 'atencion.html', 'atencion.css', 'atencion.js', 'participant-signature.js']) {
    try { h.update(require('fs').readFileSync(path.join(__dirname, 'public', f))); } catch {}
  }
  return h.digest('hex').slice(0, 16);
})();
app.get('/api/version', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ version: VERSION_PORTAL });
});
// ===== SUBIR PDF FIRMADO =====
app.post('/api/dictamenes/:id/pdf-firmado', authMiddleware, async (req, res) => {
  try {
    const { pdf_base64, nombre } = req.body;
    if (!pdf_base64) return res.status(400).json({ error: 'Falta el archivo' });
    // Validar que sea un PDF (base64 de PDF empieza con JVBERi)
    if (!pdf_base64.includes('JVBERi') && !pdf_base64.startsWith('data:application/pdf')) {
      return res.status(400).json({ error: 'El archivo debe ser un PDF' });
    }
    // Guardar solo el base64 puro sin el prefijo data:...
    const base64puro = pdf_base64.replace(/^data:application\/pdf;base64,/, '');
    await pool.query(
      'UPDATE dictamenes SET pdf_firmado=$1, pdf_firmado_nombre=$2, pdf_firmado_fecha=NOW() WHERE id=$3',
      [base64puro, nombre||'informe-firmado.pdf', req.params.id]
    );
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// Servir el PDF firmado (si existe) o el generado
app.get('/api/dictamenes/:id/pdf-firmado', authMedgrupOEmpresa, async (req, res) => {
  try {
    const r = await pool.query('SELECT pdf_firmado, pdf_firmado_nombre, turno_id, medico, empresa FROM dictamenes WHERE id=$1', [req.params.id]);
    if (!r.rows.length || !r.rows[0].pdf_firmado) return res.status(404).json({ error: 'No hay PDF firmado' });
    if (!(await puedeVerDictamen(r.rows[0], req))) return res.status(403).json({ error: 'No tenés acceso a este informe' });
    const buf = Buffer.from(r.rows[0].pdf_firmado, 'base64');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${pdfFilename(r.rows[0].pdf_firmado_nombre||'informe-firmado.pdf')}"`);
    res.send(buf);
  } catch (err) { fallo(res, err); }
});

// ===== CONTROL DE AUSENTISMO =====
// La empresa abre un caso, MEDGRUP le asigna un profesional, el profesional entrevista al
// trabajador y emite el informe. Se cobra por caso resuelto.
const ESTADOS_CASO = ['nuevo', 'asignado', 'programado', 'en-curso', 'resuelto', 'cancelado'];

// Un caso es de ausentismo salvo que se diga lo contrario. El tipo no cambia nada del
// circuito ni del control domiciliario: define cómo se llama la entrevista en la agenda, y
// de ahí lo toman el acta y el informe, que es lo que firma el médico y recibe la empresa.
const TIPOS_CONTROL = {
  ausentismo:       'Control de ausentismo',
  seguimiento_medico: 'Seguimiento médico',
  examen_periodico: 'Seguimiento por examen periódico'
};
const TIPO_CONTROL_DEFECTO = 'ausentismo';
const etiquetaControl = tipo => TIPOS_CONTROL[tipo] || TIPOS_CONTROL[TIPO_CONTROL_DEFECTO];
// Un caso avanza por estos caminos; cancelar se permite desde cualquier estado no terminal.
const TRANSICIONES_CASO = {
  'nuevo':      ['asignado', 'cancelado'],
  'asignado':   ['programado', 'nuevo', 'cancelado'],
  'programado': ['en-curso', 'asignado', 'cancelado'],
  'en-curso':   ['resuelto', 'programado', 'cancelado'],
  'resuelto':   [],
  'cancelado':  ['nuevo']
};

const SELECT_CASO = `
  SELECT c.*, m.nombre AS profesional_nombre, m.matricula AS profesional_matricula,
         m.especialidad AS profesional_especialidad,
         t.fecha AS turno_fecha, t.hora AS turno_hora, t.estado AS turno_estado,
         (SELECT COUNT(*) FROM certificados_ausentismo ce WHERE ce.caso_id = c.id) AS certificados,
         (SELECT COUNT(*) FROM informes_ausentismo i WHERE i.caso_id = c.id) AS informes_adjuntos,
         (c.estado = 'resuelto' AND c.turno_id IS NOT NULL AND NOT COALESCE(t.paciente_presencial,false) AND EXISTS (SELECT 1 FROM eventos_turno ef WHERE ef.turno_id=c.turno_id AND ef.tipo IN ('fin_consulta','cierre_inasistencia')) AND NOT EXISTS
              (SELECT 1 FROM eventos_turno et WHERE et.turno_id = c.turno_id AND et.tipo = 'union_paciente')) AS no_comparecio
  FROM casos_ausentismo c
  LEFT JOIN medicos m ON m.id = c.profesional_id
  LEFT JOIN turnos  t ON t.id = c.turno_id`;

// El profesional se identifica por su perfil de médico, no por el nombre suelto
async function medicoDelUsuario(usuario) {
  const r = await pool.query('SELECT id FROM medicos WHERE nombre=$1 AND activo=true LIMIT 1', [usuario.nombre]);
  return r.rows[0]?.id || null;
}

async function puedeVerCaso(caso, req) {
  if (req.usuario.rol === 'admin') return true;
  const miId = await medicoDelUsuario(req.usuario);
  return !!miId && caso.profesional_id === miId;
}

// Mismo criterio que puedeVerCaso pero para un turno cualquiera (junta médica, seguimiento,
// etc): el admin gestiona todos, el médico solo los que tiene asignados en turno_medicos.
async function puedeGestionarInformesDelTurno(turnoId, usuario) {
  if (usuario.rol === 'admin') return true;
  const r = await pool.query('SELECT 1 FROM turno_medicos WHERE turno_id=$1 AND medico_nombre=$2', [turnoId, usuario.nombre]);
  return r.rows.length > 0;
}

// Análogo a casoVisiblePara pero para un turno: además del staff asignado, lo puede ver la
// empresa dueña del turno.
async function turnoVisiblePara(turnoId, req) {
  const r = await pool.query('SELECT empresa FROM turnos WHERE id=$1', [turnoId]);
  if (!r.rows.length) return false;
  if (req.empresa) return r.rows[0].empresa === req.empresa.nombre;
  return puedeGestionarInformesDelTurno(turnoId, req.usuario);
}


app.get('/api/ausentismo/casos/:id/correos',authMedgrupOEmpresa,async(req,res)=>{
  try{if(!await casoVisiblePara(req.params.id,req))return res.status(403).json({error:'Sin acceso a este caso'});
    const rows=(await pool.query('SELECT id,tipo,destinatario,estado,intentos,enviado_en,creado_en FROM caso_correos WHERE caso_id=$1 ORDER BY creado_en DESC',[req.params.id])).rows;
    res.json({ok:true,correos:rows});
  }catch{res.status(500).json({error:'No se pudieron consultar los correos'});}
});
app.post('/api/ausentismo/casos/:id/correos/:correoId/reintentar',authMiddleware,async(req,res)=>{
  try{const caso=(await pool.query('SELECT * FROM casos_ausentismo WHERE id=$1',[req.params.id])).rows[0];
    if(!caso||!await puedeVerCaso(caso,req))return res.status(403).json({error:'Sin acceso a este caso'});
    const row=(await pool.query('SELECT estado FROM caso_correos WHERE id=$1 AND caso_id=$2',[req.params.correoId,req.params.id])).rows[0];
    if(!row)return res.status(404).json({error:'Correo no encontrado'});
    if(['enviado','reemplazado'].includes(row.estado))return res.status(409).json({error:'Ese correo ya fue enviado o reemplazado'});
    await pool.query("UPDATE caso_correos SET estado='pendiente',intentos=0,proximo_en=NOW() WHERE id=$1",[req.params.correoId]);
    res.json({ok:true,estado:await caseNotifications.deliver(req.params.correoId)});
  }catch{res.status(500).json({error:'No se pudo reintentar'});}
});

// --- Listado: el admin ve todo, el médico solo lo que tiene asignado ---
app.get('/api/ausentismo/casos', authMiddleware, async (req, res) => {
  try {
    const cond = [], params = [];
    if (req.usuario.rol !== 'admin') {
      const miId = await medicoDelUsuario(req.usuario);
      if (!miId) return res.json({ ok: true, casos: [] });
      params.push(miId); cond.push(`c.profesional_id = $${params.length}`);
    }
    if (req.query.estado)  { params.push(req.query.estado);  cond.push(`c.estado = $${params.length}`); }
    if (req.query.empresa) { params.push(req.query.empresa); cond.push(`c.empresa_nombre = $${params.length}`); }
    if (req.query.mes)     { params.push(req.query.mes);     cond.push(`to_char(c.creado_en,'YYYY-MM') = $${params.length}`); }
    const where = cond.length ? ' WHERE ' + cond.join(' AND ') : '';
    const r = await pool.query(`${SELECT_CASO}${where} ORDER BY c.creado_en DESC`, params);
    res.json({ ok: true, casos: r.rows });
  } catch (err) { fallo(res, err); }
});

app.get('/api/ausentismo/casos/:id', authMiddleware, async (req, res) => {
  try {
    const r = await pool.query(`${SELECT_CASO} WHERE c.id = $1`, [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Caso no encontrado' });
    if (!(await puedeVerCaso(r.rows[0], req))) return res.status(403).json({ error: 'Este caso no está asignado a vos' });
    res.json({ ok: true, caso: r.rows[0] });
  } catch (err) { fallo(res, err); }
});

require('./lib/ausentismo-workflow').registerWorkflow({app,pool,adminMiddleware,geocodificar,
  vincular:vincularASeguimientosAbiertos,TIPOS_CONTROL,notifications:caseNotifications});

// --- Edición de datos del caso (no cambia estado ni profesional: eso tiene su propia ruta) ---
app.patch('/api/ausentismo/casos/:id', adminMiddleware, async (req, res) => {
  if(req.body.trabajador_email!==undefined&&!validEmail(req.body.trabajador_email)||req.body.solicitante_email!==undefined&&!validEmail(req.body.solicitante_email))return res.status(400).json({error:'Correo inválido'});
  if (req.body.domicilio_lat != null || req.body.domicilio_lng != null) {
    if(!validCoordinates(req.body.domicilio_lat,req.body.domicilio_lng,0)) return res.status(400).json({error:'Coordenadas inválidas'});
  }
  if(req.body.radio_metros != null && (!Number.isInteger(req.body.radio_metros)||req.body.radio_metros<50||req.body.radio_metros>5000)) return res.status(400).json({error:'El radio debe estar entre 50 y 5000 metros'});
  if (req.body.excepcion_geo !== undefined && typeof req.body.excepcion_geo !== 'boolean') return res.status(400).json({error:'Excepción inválida'});
  const { trabajador_nombre, trabajador_dni, trabajador_telefono, motivo, documentacion, notas_admin, empresa_nombre,
          domicilio, domicilio_lat, domicilio_lng, radio_metros, tipo_control } = req.body;
  if (tipo_control && !TIPOS_CONTROL[tipo_control]) return res.status(400).json({ error: 'Tipo de control desconocido' });
  try {
    const chk = await pool.query('SELECT id, domicilio, turno_id FROM casos_ausentismo WHERE id=$1', [req.params.id]);
    if (!chk.rows.length) return res.status(404).json({ error: 'Caso no encontrado' });
    let empresaId;
    if (empresa_nombre) {
      const emp = await pool.query('SELECT id FROM empresas_clientes WHERE nombre=$1 LIMIT 1', [empresa_nombre]);
      empresaId = emp.rows[0]?.id || null;
    }
    // Las coordenadas siguen a la dirección: si cambió el texto y no vinieron a mano, se
    // vuelven a resolver, y si la dirección se borra las coordenadas se van con ella.
    let lat = domicilio_lat ?? null, lng = domicilio_lng ?? null, motivoGeo = null;
    let tocaCoords = domicilio_lat !== undefined;
    if (domicilio !== undefined && domicilio !== chk.rows[0].domicilio && domicilio_lat === undefined) {
      tocaCoords = true;
      if (domicilio) {
        const g = await geocodificar(domicilio);
        if (g.punto) { lat = g.punto.lat; lng = g.punto.lng; } else { motivoGeo = g.motivo; }
      }
    }
    await pool.query(
      `UPDATE casos_ausentismo SET
         empresa_nombre      = COALESCE($1, empresa_nombre),
         empresa_id          = CASE WHEN $1::text IS NULL THEN empresa_id ELSE $2 END,
         trabajador_nombre   = COALESCE($3, trabajador_nombre),
         trabajador_dni      = COALESCE($4, trabajador_dni),
         trabajador_telefono = COALESCE($5, trabajador_telefono),
         motivo              = COALESCE($6, motivo),
         documentacion       = COALESCE($7, documentacion),
         notas_admin         = COALESCE($8, notas_admin),
         domicilio           = COALESCE($9, domicilio),
         domicilio_lat       = CASE WHEN $10::boolean THEN $11 ELSE domicilio_lat END,
         domicilio_lng       = CASE WHEN $10::boolean THEN $12 ELSE domicilio_lng END,
         radio_metros        = COALESCE($13, radio_metros),
         tipo_control        = COALESCE($14, tipo_control),
         excepcion_geo       = COALESCE($16, excepcion_geo)
       WHERE id = $15`,
      [empresa_nombre || null, empresaId ?? null, trabajador_nombre || null, trabajador_dni ?? null,
       trabajador_telefono ?? null, motivo ?? null, documentacion ?? null, notas_admin ?? null,
       domicilio ?? null, tocaCoords, lat, lng, radio_metros || null, tipo_control || null, req.params.id, req.body.excepcion_geo ?? null]);
    if(req.body.trabajador_email!==undefined || req.body.solicitante_email!==undefined){
      if(req.body.trabajador_email!==undefined&&!validEmail(req.body.trabajador_email)||req.body.solicitante_email!==undefined&&!validEmail(req.body.solicitante_email))return res.status(400).json({error:'Correo inválido'});
      await pool.query('UPDATE casos_ausentismo SET trabajador_email=COALESCE($1,trabajador_email),solicitante_email=COALESCE($2,solicitante_email) WHERE id=$3',[req.body.trabajador_email??null,req.body.solicitante_email??null,req.params.id]);
    }
    // Si la entrevista ya estaba creada, el tipo tiene que seguir al caso: el acta y el
    // informe se nombran desde el turno, no desde acá.
    if (tipo_control && chk.rows[0].turno_id) {
      await pool.query('UPDATE turnos SET tipo=$1 WHERE id=$2', [etiquetaControl(tipo_control), chk.rows[0].turno_id]);
    }
    if (chk.rows[0].turno_id && (tocaCoords || radio_metros !== undefined || req.body.excepcion_geo !== undefined)) {
      await turnoChat.resetVerification(chk.rows[0].turno_id);
    }
    res.json({ ok: true, domicilio_ubicado: tocaCoords ? lat != null : undefined, motivo_geocode: motivoGeo });
  } catch (err) { fallo(res, err); }
});

// Borra el caso de verdad, para limpiar pruebas o altas cargadas por error. Cancelar es lo
// habitual; esto es la puerta de atrás. La entrevista se creó por y para este caso, así que
// se va con él junto al informe, las firmas y los certificados.
app.delete('/api/ausentismo/casos/:id', adminMiddleware, async (req, res) => {
  try {
    const chk = await pool.query('SELECT trabajador_nombre, turno_id FROM casos_ausentismo WHERE id=$1', [req.params.id]);
    if (!chk.rows.length) return res.status(404).json({ error: 'Caso no encontrado' });
    const { trabajador_nombre, turno_id } = chk.rows[0];

    // Primero el caso: certificados e intentos de ingreso caen solos por ON DELETE CASCADE,
    // y así el turno queda sin nadie apuntándolo.
    await pool.query('DELETE FROM casos_ausentismo WHERE id=$1', [req.params.id]);
    if (turno_id) await borrarTurnoEnCascada(turno_id);

    res.json({ ok: true, trabajador: trabajador_nombre, turno_borrado: !!turno_id });
  } catch (err) { fallo(res, err); }
});

// Qué se va a perder si se borra el caso: se lo muestra antes de confirmar
app.get('/api/ausentismo/casos/:id/impacto-borrado', adminMiddleware, async (req, res) => {
  try {
    const c = await pool.query('SELECT trabajador_nombre, turno_id FROM casos_ausentismo WHERE id=$1', [req.params.id]);
    if (!c.rows.length) return res.status(404).json({ error: 'Caso no encontrado' });
    const { trabajador_nombre, turno_id } = c.rows[0];
    const contar = async (sql, p) => Number((await pool.query(sql, p)).rows[0].count);

    const certificados = await contar('SELECT COUNT(*) FROM certificados_ausentismo WHERE caso_id=$1', [req.params.id]);
    let informes = 0, firmas = 0;
    if (turno_id) {
      informes = await contar('SELECT COUNT(*) FROM dictamenes WHERE turno_id=$1', [turno_id]);
      firmas = await contar(
        `SELECT COUNT(*) FROM firmas_dictamen WHERE dictamen_id IN (SELECT id FROM dictamenes WHERE turno_id=$1)`, [turno_id]);
    }
    res.json({ ok: true, trabajador: trabajador_nombre, tiene_turno: !!turno_id, certificados, informes, firmas });
  } catch (err) { fallo(res, err); }
});

// --- Asignar o reasignar el profesional ---
app.post('/api/ausentismo/casos/:id/asignar', adminMiddleware, async (req, res) => {
  const { profesional_id } = req.body;
  try {
    const caso = await pool.query('SELECT estado FROM casos_ausentismo WHERE id=$1', [req.params.id]);
    if (!caso.rows.length) return res.status(404).json({ error: 'Caso no encontrado' });
    if (['resuelto', 'cancelado'].includes(caso.rows[0].estado)) {
      return res.status(400).json({ error: 'El caso ya está cerrado' });
    }
    if (!profesional_id) {
      // Desasignar: vuelve a la bandeja de casos nuevos
      await pool.query(`UPDATE casos_ausentismo SET profesional_id=NULL, estado='nuevo' WHERE id=$1`, [req.params.id]);
      return res.json({ ok: true, estado: 'nuevo' });
    }
    const m = await pool.query('SELECT nombre FROM medicos WHERE id=$1 AND activo=true', [profesional_id]);
    if (!m.rows.length) return res.status(400).json({ error: 'Ese profesional no existe o está inactivo' });
    // Si ya estaba más avanzado, reasignar no lo hace retroceder
    const nuevoEstado = caso.rows[0].estado === 'nuevo' ? 'asignado' : caso.rows[0].estado;
    await pool.query('UPDATE casos_ausentismo SET profesional_id=$1, estado=$2 WHERE id=$3',
      [profesional_id, nuevoEstado, req.params.id]);
    res.json({ ok: true, profesional: m.rows[0].nombre, estado: nuevoEstado });
  } catch (err) { fallo(res, err); }
});

// --- Cambio de estado, respetando el circuito ---
app.patch('/api/ausentismo/casos/:id/estado', authMiddleware, async (req, res) => {
  const { estado } = req.body;
  if (!ESTADOS_CASO.includes(estado)) return res.status(400).json({ error: 'Estado inválido' });
  try {
    const r = await pool.query('SELECT * FROM casos_ausentismo WHERE id=$1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Caso no encontrado' });
    const caso = r.rows[0];
    if (!(await puedeVerCaso(caso, req))) return res.status(403).json({ error: 'Este caso no está asignado a vos' });

    if (estado === caso.estado) return res.json({ ok: true, estado });
    if (!TRANSICIONES_CASO[caso.estado].includes(estado)) {
      return res.status(400).json({ error: `Un caso "${caso.estado}" no puede pasar a "${estado}"` });
    }
    if (estado === 'asignado' && !caso.profesional_id) {
      return res.status(400).json({ error: 'Asigná un profesional antes de avanzar el caso' });
    }
    // resuelto_en es lo que después se factura, así que se sella acá y se limpia si vuelve atrás
    await pool.query(
      `UPDATE casos_ausentismo SET estado=$1::varchar, resuelto_en = CASE WHEN $1::varchar='resuelto' THEN NOW() ELSE NULL END WHERE id=$2`,
      [estado, req.params.id]);
    res.json({ ok: true, estado });
  } catch (err) { fallo(res, err); }
});

// ===== CONTROL DOMICILIARIO POR UBICACIÓN =====
// El reposo del trabajador es en su domicilio, así que al entrar a la entrevista se compara
// la posición que reporta su dispositivo contra la del domicilio que cargó la empresa.
// La decisión de aceptar o rechazar es SIEMPRE del servidor: el navegador solo aporta el dato.
const RADIO_POR_DEFECTO = 300;   // metros
const PRECISION_MAXIMA = 200;    // si el margen de error supera esto, no es una lectura de GPS

// Distancia sobre la superficie terrestre entre dos coordenadas, en metros (Haversine)
function distanciaMetros(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2) ** 2 +
    Math.cos(lat1 * Math.PI/180) * Math.cos(lat2 * Math.PI/180) * Math.sin(dLng/2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Un problema de configuración de la clave y una dirección mal escrita fallan igual desde
// afuera, así que se traduce el estado que devuelve Google en algo accionable.
const MOTIVOS_GEOCODE = {
  ZERO_RESULTS:            'No se pudo ubicar esa dirección. Probá agregando la ciudad y la provincia.',
  REQUEST_DENIED:          'Google rechazó la consulta. Suele ser porque la Geocoding API no está habilitada en el proyecto, porque falta activar la facturación, o porque la clave quedó restringida a "Sitios web" (tiene que ser una clave de servidor, sin restricción por URL).',
  OVER_QUERY_LIMIT:        'Se agotó la cuota de Google por hoy. Cargá las coordenadas a mano y revisá la facturación del proyecto.',
  OVER_DAILY_LIMIT:        'Google no está aceptando consultas con esta clave. Revisá que el proyecto tenga la facturación activa.',
  INVALID_REQUEST:         'La dirección quedó vacía o mal formada.',
  UNKNOWN_ERROR:           'Google tuvo un problema momentáneo. Probá de nuevo en unos segundos.'
};

// Convierte una dirección escrita en coordenadas. La clave vive solo en el servidor.
// Devuelve siempre { punto, motivo }: punto en null significa que no se pudo ubicar, y el
// caso igual se guarda, pero sin control por ubicación.
async function geocodificar(direccion) {
  if (!direccion || !direccion.trim()) return { punto: null, motivo: MOTIVOS_GEOCODE.INVALID_REQUEST };
  if (!GOOGLE_MAPS_API_KEY) return { punto: null, motivo: 'Falta configurar GOOGLE_MAPS_API_KEY en Railway.' };
  try {
    const url = 'https://maps.googleapis.com/maps/api/geocode/json?address=' +
      encodeURIComponent(direccion.trim()) + '&region=ar&key=' + GOOGLE_MAPS_API_KEY;
    const r = await fetch(url);
    const data = await r.json();
    if (data.status !== 'OK' || !data.results?.length) {
      // El detalle de Google (error_message) solo se loguea: puede filtrar datos del proyecto
      console.error('Geocode falló:', data.status, data.error_message || '');
      return { punto: null, estado: data.status,
        motivo: MOTIVOS_GEOCODE[data.status] || `Google respondió "${data.status}".` };
    }
    const loc = data.results[0].geometry.location;
    return { punto: { lat: loc.lat, lng: loc.lng, normalizada: data.results[0].formatted_address } };
  } catch (err) {
    console.error('Geocode sin respuesta:', err.message);
    return { punto: null, motivo: 'No pudimos comunicarnos con Google. Probá de nuevo.' };
  }
}

app.post('/api/geocode', authMedgrupOEmpresa, async (req, res) => {
  const { direccion } = req.body;
  if (!direccion || !direccion.trim()) return res.status(400).json({ error: 'Escribí la dirección' });
  if (!GOOGLE_MAPS_API_KEY) {
    return res.status(503).json({ code:'SIN_CLAVE', error: 'Falta configurar GOOGLE_MAPS_API_KEY en Railway. Mientras tanto podés pegar las coordenadas a mano.' });
  }
  const { punto, motivo, estado } = await geocodificar(direccion);
  if (!punto) return res.status(400).json({ code: estado === 'ZERO_RESULTS' ? 'NO_ENCONTRADA' : 'GEOCODE_FALLO', error: motivo });
  res.json({ ok: true, lat: punto.lat, lng: punto.lng, direccion_normalizada: punto.normalizada });
});

// Página a la que entra el trabajador. El link lleva un token al azar porque el id del turno
// es adivinable, y sin esto cualquiera podría probar entradas ajenas.
app.get('/ingreso/:token', (req, res) => res.sendFile(path.join(__dirname, 'public', 'ingreso.html')));

app.get('/api/ingreso/:token', async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT c.trabajador_nombre, c.domicilio, c.domicilio_lat, c.estado, c.tipo_control, c.excepcion_geo, c.radio_metros, t.fecha, t.hora
      FROM casos_ausentismo c LEFT JOIN turnos t ON t.id = c.turno_id
      WHERE c.token_ingreso=$1`, [req.params.token]);
    if (!r.rows.length) return res.status(404).json({ error: 'Este link no es válido o ya venció.' });
    const c = r.rows[0];
    // El trabajador ve el nombre del control que le corresponde: la página es la misma, pero
    // no se le puede decir "control de ausentismo" a quien viene por un examen periódico.
    res.json({ ok: true, trabajador: c.trabajador_nombre, fecha: c.fecha, hora: c.hora,
      domicilio: c.domicilio || null, tiene_domicilio: c.domicilio_lat != null, excepcion_geo: c.excepcion_geo,
      tipo_control: c.tipo_control || TIPO_CONTROL_DEFECTO, control: etiquetaControl(c.tipo_control),
      radio: c.radio_metros || RADIO_POR_DEFECTO,
      cerrado: ['resuelto','cancelado'].includes(c.estado) });
  } catch (err) { fallo(res, err); }
});

app.post('/api/ingreso/:token/verificar', async (req, res) => {
  const { lat, lng, precision } = req.body || {};
  const ip = clientIp(req);
  let caso = null;
  const registrar = (resultado, distancia) => pool.query(
    `INSERT INTO ingresos_ubicacion (caso_id, turno_id, lat, lng, precision_metros, distancia_metros, resultado, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [caso?.id || null, caso?.turno_id || null, lat ?? null, lng ?? null, precision ?? null,
     distancia ?? null, resultado, ip]).catch(()=>{});
  try {
    const r = await pool.query(`
      SELECT c.*, t.link_paciente
      FROM casos_ausentismo c LEFT JOIN turnos t ON t.id = c.turno_id
      WHERE c.token_ingreso=$1`, [req.params.token]);
    if (!r.rows.length) return res.status(404).json({ code:'LINK_INVALIDO', error: 'Este link no es válido o ya venció.' });
    caso = r.rows[0];

    if (['resuelto','cancelado'].includes(caso.estado)) {
      await registrar('caso_cerrado', null);
      return res.status(403).json({ code:'CASO_CERRADO', error: 'Esta entrevista ya está cerrada.' });
    }
    if (!caso.link_paciente) {
      await registrar('sin_entrevista', null);
      return res.status(403).json({ code:'SIN_ENTREVISTA', error: 'Todavía no hay una entrevista programada. Aguardá a que te avisemos.' });
    }
    if (caso.excepcion_geo === true) {
      await pool.query(
        "INSERT INTO ingresos_ubicacion (caso_id,turno_id,resultado,ip) VALUES ($1,$2,'excepcion_geo',$3)",
        [caso.id, caso.turno_id, ip]);
      return res.json({ok:true, link:await turnoChat.verifiedLink(caso.turno_id,caso.link_paciente), excepcion_geo:true});
    }
    if (caso.domicilio_lat == null || caso.domicilio_lng == null) {
      await registrar('domicilio_sin_coordenadas', null);
      return res.status(403).json({ code:'SIN_DOMICILIO', error: 'Tu domicilio todavía no está verificado en el sistema. Avisale a tu empresa.' });
    }
    if (lat == null || lng == null) {
      await registrar('sin_ubicacion', null);
      return res.status(403).json({ code:'SIN_UBICACION', error: 'No pudimos obtener tu ubicación. Activá el GPS y permití el acceso a la ubicación para poder ingresar.' });
    }
    if (!validCoordinates(lat,lng,precision)) return res.status(400).json({code:'UBICACION_INVALIDA',error:'La ubicación recibida no es válida. Volvé a obtenerla desde tu dispositivo.'});
    if (precision > PRECISION_MAXIMA) {
      await registrar('precision_baja', null);
      return res.status(403).json({ code:'PRECISION_BAJA', precision: Math.round(precision),
        error: `La señal de ubicación es muy débil (margen de ${Math.round(precision)} m). Salí al exterior o acercate a una ventana y volvé a intentar.` });
    }

    const radio = caso.radio_metros || RADIO_POR_DEFECTO;
    const distancia = distanciaMetros(lat, lng, caso.domicilio_lat, caso.domicilio_lng);
    if (distancia > radio) {
      await registrar('fuera_de_rango', distancia);
      return res.status(403).json({ code:'FUERA_DE_RANGO', distancia: Math.round(distancia), radio,
        error: `Estás a ${Math.round(distancia)} m de tu domicilio. El control es domiciliario, así que tenés que estar a menos de ${radio} m para ingresar.` });
    }

    await registrar('aceptado', distancia);
    res.json({ ok: true, link: await turnoChat.verifiedLink(caso.turno_id,caso.link_paciente), distancia: Math.round(distancia) });
  } catch (err) { fallo(res, err); }
});

// Historial de intentos: es la prueba de que el trabajador estaba (o no) en su domicilio,
// así que el profesional que lleva el caso lo tiene a mano al redactar el informe.
app.get('/api/ausentismo/casos/:id/ingresos', authMiddleware, async (req, res) => {
  try {
    const c = await pool.query('SELECT * FROM casos_ausentismo WHERE id=$1', [req.params.id]);
    if (!c.rows.length) return res.status(404).json({ error: 'Caso no encontrado' });
    if (!(await puedeVerCaso(c.rows[0], req))) return res.status(403).json({ error: 'Este caso no está asignado a vos' });
    const r = await pool.query(
      `SELECT id, lat, lng, precision_metros, distancia_metros, resultado, ip, creado_en
       FROM ingresos_ubicacion WHERE caso_id=$1 ORDER BY creado_en DESC`, [req.params.id]);
    res.json({ ok: true, ingresos: r.rows, radio: c.rows[0].radio_metros || RADIO_POR_DEFECTO });
  } catch (err) { fallo(res, err); }
});

// --- Certificados médicos adjuntos al caso ---
// Los sube tanto la empresa (que es quien los recibe del trabajador) como MEDGRUP, así que
// estos endpoints aceptan las dos sesiones y después se fija quién puede ver ese caso.
const CERT_MAX_BYTES = 5 * 1024 * 1024;
const CERT_TIPOS = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

function authMedgrupOEmpresa(req, res, next) {
  const t = req.headers['x-session-token'];
  const e = req.headers['x-empresa-token'];
  if (t && sessions[t]) { req.usuario = sessions[t]; return next(); }
  if (e && empresaSessions[e]) { req.empresa = empresaSessions[e]; return next(); }
  return res.status(401).json({ error: 'No autorizado', needsLogin: true });
}

// Devuelve el caso si quien pregunta puede verlo, false si no, y null si no existe
async function casoVisiblePara(casoId, req) {
  const r = await pool.query('SELECT id, empresa_nombre, profesional_id, trabajador_nombre FROM casos_ausentismo WHERE id=$1', [casoId]);
  if (!r.rows.length) return null;
  const caso = r.rows[0];
  if (req.empresa) return caso.empresa_nombre === req.empresa.nombre ? caso : false;
  if (req.usuario.rol === 'admin') return caso;
  const miId = await medicoDelUsuario(req.usuario);
  return (miId && caso.profesional_id === miId) ? caso : false;
}

app.post('/api/ausentismo/casos/:id/certificados', authMedgrupOEmpresa, async (req, res) => {
  try {
    const caso = await casoVisiblePara(req.params.id, req);
    if (caso === null) return res.status(404).json({ error: 'Caso no encontrado' });
    if (caso === false) return res.status(403).json({ error: 'No tenés acceso a este caso' });

    const { nombre_archivo, tipo_mime, archivo_base64 } = req.body;
    if (!archivo_base64 || !nombre_archivo) return res.status(400).json({ error: 'Falta el archivo' });
    if (tipo_mime && !CERT_TIPOS.includes(tipo_mime)) {
      return res.status(400).json({ error: 'Solo se aceptan archivos PDF, JPG, PNG o WEBP' });
    }
    const limpio = archivo_base64.replace(/^data:[^;]+;base64,/, '');
    const bytes = Math.round(limpio.length * 3 / 4);
    if (bytes > CERT_MAX_BYTES) {
      return res.status(413).json({ error: `El archivo pesa ${(bytes/1024/1024).toFixed(1)} MB y el máximo es 5 MB. Sacale una foto con menos calidad o comprimí el PDF.` });
    }
    const quien = req.empresa ? `${req.empresa.nombre} (empresa)` : req.usuario.nombre;
    const r = await pool.query(
      `INSERT INTO certificados_ausentismo (caso_id, nombre_archivo, tipo_mime, tamano_bytes, archivo_base64, subido_por)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, creado_en`,
      [req.params.id, nombreArchivoSeguro(nombre_archivo), tipo_mime || '', bytes, limpio, quien]);
    res.json({ ok: true, id: r.rows[0].id, creado_en: r.rows[0].creado_en });
  } catch (err) { fallo(res, err); }
});

app.get('/api/ausentismo/casos/:id/certificados', authMedgrupOEmpresa, async (req, res) => {
  try {
    const caso = await casoVisiblePara(req.params.id, req);
    if (caso === null) return res.status(404).json({ error: 'Caso no encontrado' });
    if (caso === false) return res.status(403).json({ error: 'No tenés acceso a este caso' });
    // Sin el archivo: el listado tiene que ser liviano
    const r = await pool.query(
      `SELECT id, nombre_archivo, tipo_mime, tamano_bytes, subido_por, creado_en
       FROM certificados_ausentismo WHERE caso_id=$1 ORDER BY creado_en ASC`, [req.params.id]);
    res.json({ ok: true, certificados: r.rows });
  } catch (err) { fallo(res, err); }
});

// Lo que la empresa cargó al abrir el caso, visto desde la videollamada. Durante el control
// el médico necesita el certificado a mano —es lo que tiene que contrastar con lo que le
// refiere el trabajador—, y ahí no tiene el módulo de ausentismo a la vista.
app.get('/api/turnos/:id/caso', authMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM casos_ausentismo WHERE turno_id=$1 LIMIT 1', [req.params.id]);
    if (!r.rows.length) return res.json({ ok: true, caso: null });
    const caso = r.rows[0];

    // Lo ve el profesional que lleva el caso, cualquier médico sentado en ese turno (juntas)
    // o el admin. Un médico ajeno al turno no tiene por qué ver el certificado de nadie.
    if (req.usuario.rol !== 'admin') {
      const miId = await medicoDelUsuario(req.usuario);
      const enElTurno = await pool.query(
        'SELECT 1 FROM turno_medicos WHERE turno_id=$1 AND medico_nombre=$2', [req.params.id, req.usuario.nombre]);
      if (!(miId && caso.profesional_id === miId) && !enElTurno.rows.length) {
        return res.status(403).json({ error: 'Este caso no está asignado a vos' });
      }
    }

    const certificados = (await pool.query(
      `SELECT id, nombre_archivo, tipo_mime, tamano_bytes, subido_por, creado_en
       FROM certificados_ausentismo WHERE caso_id=$1 ORDER BY creado_en ASC`, [caso.id])).rows;
    // El resultado del control domiciliario: el médico lo tiene que poder afirmar en el informe
    const v = await pool.query(
      `SELECT distancia_metros, creado_en FROM ingresos_ubicacion
       WHERE caso_id=$1 AND resultado='aceptado' ORDER BY creado_en DESC LIMIT 1`, [caso.id]);

    res.json({ ok: true, certificados, verificacion: v.rows[0] || null,
      caso: { id: caso.id, trabajador_nombre: caso.trabajador_nombre, empresa_nombre: caso.empresa_nombre,
              motivo: caso.motivo, documentacion: caso.documentacion, domicilio: caso.domicilio,
              excepcion_geo: caso.excepcion_geo,
              radio_metros: caso.radio_metros || RADIO_POR_DEFECTO,
              tipo_control: caso.tipo_control || TIPO_CONTROL_DEFECTO } });
  } catch (err) { fallo(res, err); }
});

app.get('/api/ausentismo/certificados/:certId', authMedgrupOEmpresa, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM certificados_ausentismo WHERE id=$1', [req.params.certId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Certificado no encontrado' });
    const cert = r.rows[0];
    const caso = await casoVisiblePara(cert.caso_id, req);
    if (!caso) return res.status(403).json({ error: 'No tenés acceso a este certificado' });

    const buf = Buffer.from(cert.archivo_base64, 'base64');
    res.setHeader('Content-Type', cert.tipo_mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${(cert.nombre_archivo||'certificado').replace(/"/g,'')}"`);
    res.send(buf);
  } catch (err) { fallo(res, err); }
});

// --- Informes del caso ---
// Un caso puede cerrar con más de un informe. Estos son los que ya vienen redactados fuera
// del sistema; los que emite la app viven en dictamenes y se listan aparte. A diferencia de
// los certificados, que los aporta la empresa, el informe lo produce MEDGRUP: la empresa
// solo lo lee.
app.post('/api/ausentismo/casos/:id/informes', authMiddleware, async (req, res) => {
  try {
    const c = await pool.query('SELECT * FROM casos_ausentismo WHERE id=$1', [req.params.id]);
    if (!c.rows.length) return res.status(404).json({ error: 'Caso no encontrado' });
    if (!(await puedeVerCaso(c.rows[0], req))) return res.status(403).json({ error: 'Este caso no está asignado a vos' });

    const { titulo, nombre_archivo, tipo_mime, archivo_base64 } = req.body;
    if (!archivo_base64 || !nombre_archivo) return res.status(400).json({ error: 'Falta el archivo' });
    if (tipo_mime && !CERT_TIPOS.includes(tipo_mime)) {
      return res.status(400).json({ error: 'Solo se aceptan archivos PDF, JPG, PNG o WEBP' });
    }
    const limpio = archivo_base64.replace(/^data:[^;]+;base64,/, '');
    const bytes = Math.round(limpio.length * 3 / 4);
    if (bytes > CERT_MAX_BYTES) {
      return res.status(413).json({ error: `El archivo pesa ${(bytes/1024/1024).toFixed(1)} MB y el máximo es 5 MB. Comprimí el PDF o bajale la calidad.` });
    }
    const r = await pool.query(
      `INSERT INTO informes_ausentismo (caso_id, titulo, nombre_archivo, tipo_mime, tamano_bytes, archivo_base64, subido_por)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, creado_en`,
      [req.params.id, (titulo || '').slice(0, 300), nombreArchivoSeguro(nombre_archivo),
       tipo_mime || '', bytes, limpio, req.usuario.nombre]);
    res.json({ ok: true, id: r.rows[0].id, creado_en: r.rows[0].creado_en });
  } catch (err) { fallo(res, err); }
});

// Lo lee también la empresa: es el resultado por el que abrió el caso
app.get('/api/ausentismo/casos/:id/informes', authMedgrupOEmpresa, async (req, res) => {
  try {
    const caso = await casoVisiblePara(req.params.id, req);
    if (caso === null) return res.status(404).json({ error: 'Caso no encontrado' });
    if (caso === false) return res.status(403).json({ error: 'No tenés acceso a este caso' });
    const r = await pool.query(
      `SELECT id, titulo, nombre_archivo, tipo_mime, tamano_bytes, subido_por, creado_en
       FROM informes_ausentismo WHERE caso_id=$1 ORDER BY creado_en ASC`, [req.params.id]);
    res.json({ ok: true, informes: r.rows });
  } catch (err) { fallo(res, err); }
});

// --- Informes adicionales de un turno cualquiera (junta médica, seguimiento, control de
// licencia, etc): mismo mecanismo que los de un caso de ausentismo, pero sin pasar por
// casos_ausentismo. Un turno puede tratarse en más de un momento y cerrar con más de un
// informe redactado aparte.
app.post('/api/turnos/:id/informes', authMiddleware, async (req, res) => {
  try {
    const t = await pool.query('SELECT id FROM turnos WHERE id=$1', [req.params.id]);
    if (!t.rows.length) return res.status(404).json({ error: 'Turno no encontrado' });
    if (!(await puedeGestionarInformesDelTurno(req.params.id, req.usuario))) {
      return res.status(403).json({ error: 'Este turno no está asignado a vos' });
    }
    const { titulo, nombre_archivo, tipo_mime, archivo_base64 } = req.body;
    if (!archivo_base64 || !nombre_archivo) return res.status(400).json({ error: 'Falta el archivo' });
    if (tipo_mime && !CERT_TIPOS.includes(tipo_mime)) {
      return res.status(400).json({ error: 'Solo se aceptan archivos PDF, JPG, PNG o WEBP' });
    }
    const limpio = archivo_base64.replace(/^data:[^;]+;base64,/, '');
    const bytes = Math.round(limpio.length * 3 / 4);
    if (bytes > CERT_MAX_BYTES) {
      return res.status(413).json({ error: `El archivo pesa ${(bytes/1024/1024).toFixed(1)} MB y el máximo es 5 MB. Comprimí el PDF o bajale la calidad.` });
    }
    const r = await pool.query(
      `INSERT INTO informes_ausentismo (turno_id, titulo, nombre_archivo, tipo_mime, tamano_bytes, archivo_base64, subido_por)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, creado_en`,
      [req.params.id, (titulo || '').slice(0, 300), nombreArchivoSeguro(nombre_archivo),
       tipo_mime || '', bytes, limpio, req.usuario.nombre]);
    res.json({ ok: true, id: r.rows[0].id, creado_en: r.rows[0].creado_en });
  } catch (err) { fallo(res, err); }
});

// Lo lee también la empresa dueña del turno
app.get('/api/turnos/:id/informes', authMedgrupOEmpresa, async (req, res) => {
  try {
    if (!(await turnoVisiblePara(req.params.id, req))) {
      const t = await pool.query('SELECT 1 FROM turnos WHERE id=$1', [req.params.id]);
      return res.status(t.rows.length ? 403 : 404).json({ error: t.rows.length ? 'No tenés acceso a este turno' : 'Turno no encontrado' });
    }
    const r = await pool.query(
      `SELECT id, titulo, nombre_archivo, tipo_mime, tamano_bytes, subido_por, creado_en
       FROM informes_ausentismo WHERE turno_id=$1 ORDER BY creado_en ASC`, [req.params.id]);
    res.json({ ok: true, informes: r.rows });
  } catch (err) { fallo(res, err); }
});

app.get('/api/ausentismo/informes/:informeId', authMedgrupOEmpresa, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM informes_ausentismo WHERE id=$1', [req.params.informeId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Informe no encontrado' });
    const inf = r.rows[0];
    const visible = inf.caso_id ? await casoVisiblePara(inf.caso_id, req) : await turnoVisiblePara(inf.turno_id, req);
    if (!visible) return res.status(403).json({ error: 'No tenés acceso a este informe' });
    res.setHeader('Content-Type', inf.tipo_mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${(inf.nombre_archivo||'informe').replace(/"/g,'')}"`);
    res.send(Buffer.from(inf.archivo_base64, 'base64'));
  } catch (err) { fallo(res, err); }
});

app.delete('/api/ausentismo/informes/:informeId', adminMiddleware, async (req, res) => {
  try {
    const r = await pool.query('DELETE FROM informes_ausentismo WHERE id=$1 RETURNING nombre_archivo', [req.params.informeId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Informe no encontrado' });
    res.json({ ok: true, nombre: r.rows[0].nombre_archivo });
  } catch (err) { fallo(res, err); }
});

app.delete('/api/ausentismo/certificados/:certId', adminMiddleware, async (req, res) => {
  try {
    const r = await pool.query('DELETE FROM certificados_ausentismo WHERE id=$1 RETURNING nombre_archivo', [req.params.certId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Certificado no encontrado' });
    res.json({ ok: true, nombre: r.rows[0].nombre_archivo });
  } catch (err) { fallo(res, err); }
});

// --- Programar la entrevista: crea la videollamada y engancha el caso al flujo de turnos ---
// Lo hace el profesional asignado (o el admin). A partir de acá el caso vive como un turno
// normal: videollamada, informe, firma y PDF, sin nada especial.
// Con "ahora" el control arranca en el momento, sin horario pactado: es la modalidad sorpresa,
// que es la que le da sentido al control de ausentismo. El turno igual necesita fecha y hora
// para vivir en la agenda, así que se toman del reloj.
app.post('/api/ausentismo/casos/:id/programar', authMiddleware, async (req, res) => {
  const { tipo_control, ahora } = req.body;
  let { fecha, hora } = req.body;
  if (ahora) {
    const ahoraArg = new Date(new Date().toLocaleString('en-US', { timeZone: ZONA_ARG }));
    fecha = `${ahoraArg.getFullYear()}-${String(ahoraArg.getMonth()+1).padStart(2,'0')}-${String(ahoraArg.getDate()).padStart(2,'0')}`;
    hora  = `${String(ahoraArg.getHours()).padStart(2,'0')}:${String(ahoraArg.getMinutes()).padStart(2,'0')}`;
  }
  if (!fecha || !hora) return res.status(400).json({ error: 'Indicá fecha y hora de la entrevista' });
  if (tipo_control && !TIPOS_CONTROL[tipo_control]) return res.status(400).json({ error: 'Tipo de control desconocido' });
  try {
    const r = await pool.query(`
      SELECT c.*, m.nombre AS profesional_nombre
      FROM casos_ausentismo c LEFT JOIN medicos m ON m.id = c.profesional_id
      WHERE c.id = $1`, [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Caso no encontrado' });
    const caso = r.rows[0];
    if (!(await puedeVerCaso(caso, req))) return res.status(403).json({ error: 'Este caso no está asignado a vos' });
    if (['resuelto', 'cancelado'].includes(caso.estado)) return res.status(400).json({ error: 'El caso ya está cerrado' });
    if (!caso.profesional_id) return res.status(400).json({ error: 'El caso todavía no tiene profesional asignado' });
    const destinatario=validEmail(req.body.trabajador_email || caso.trabajador_email);
    if(!destinatario)return res.status(400).json({error:'Cargá un correo válido del paciente para enviar la invitación'});
    caso.trabajador_email=destinatario;
    await pool.query('UPDATE casos_ausentismo SET trabajador_email=$1 WHERE id=$2',[destinatario,caso.id]);
    async function invitationResult(turnoId){
      const link=await shortLinks.shorten(new URL(await turnoChat.invitationLink(turnoId,linkIngreso),baseUrlApp()).href);
      const fingerprint=crypto.createHash('sha256').update(JSON.stringify([fecha,hora,destinatario])).digest('hex');
      const revision=(await pool.query(`UPDATE casos_ausentismo SET visita_mail_version=CASE WHEN visita_mail_fingerprint IS DISTINCT FROM $1 THEN visita_mail_version+1 ELSE visita_mail_version END,
        visita_mail_fingerprint=$1 WHERE id=$2 RETURNING visita_mail_version`,[fingerprint,caso.id])).rows[0];
      caso.visita_mail_version=revision.visita_mail_version;
      const job=await caseNotifications.visit(pool,caso,{fecha,hora,link,ahora});
      return {link,correo:await caseNotifications.deliver(job)};
    }


    // El trabajador entra por una página nuestra, no directo a la videollamada: ahí se le
    // pide la ubicación. Si tuviera el link de Daily se saltearía el control domiciliario.
    let token = caso.token_ingreso;
    if (!token) {
      token = crypto.randomBytes(24).toString('hex');
      await pool.query('UPDATE casos_ausentismo SET token_ingreso=$1 WHERE id=$2', [token, req.params.id]);
    }
    const linkIngreso = `${baseUrlApp()}/ingreso/${token}`;

    // El tipo se puede corregir al programar: es el último momento en que se elige cómo se va
    // a llamar esta entrevista en el acta y en el informe.
    const tipoCaso = tipo_control || caso.tipo_control || TIPO_CONTROL_DEFECTO;
    if (tipo_control && tipo_control !== caso.tipo_control) {
      await pool.query('UPDATE casos_ausentismo SET tipo_control=$1 WHERE id=$2', [tipo_control, req.params.id]);
    }

    // El instante real del control: se sella acá cuando se dispara inmediato, y si no lo hace
    // después avanzarCasoDelTurno al pasar a "en-curso". Una vez sellado no se pisa.
    if (ahora) {
      await pool.query(
        `UPDATE casos_ausentismo SET control_iniciado_en = COALESCE(control_iniciado_en, NOW()) WHERE id=$1`,
        [req.params.id]);
    }

    // Reprogramar: si ya tenía entrevista se mueve la fecha, no se crea otra sala
    if (caso.turno_id) {
      await turnoChat.resetVerification(caso.turno_id);
      await pool.query('UPDATE turnos SET fecha=$1, hora=$2, tipo=$3 WHERE id=$4',
        [fecha, hora, etiquetaControl(tipoCaso), caso.turno_id]);
      const notification=await invitationResult(caso.turno_id);
      return res.json({ ok: true, turno_id: caso.turno_id, link_paciente: notification.link, correo_invitacion:notification.correo, reprogramado: true, hora, fecha });
    }

    const creado = await crearTurnoConVideollamada({
      paciente: caso.trabajador_nombre,
      medicos: [caso.profesional_nombre],
      tipo: etiquetaControl(tipoCaso),
      fecha, hora,
      empresa: caso.empresa_nombre,
      motivo: caso.motivo || '',
      telefono: caso.trabajador_telefono || ''
    });
    await pool.query(`UPDATE casos_ausentismo SET turno_id=$1, estado='programado' WHERE id=$2`,
      [creado.turnoId, req.params.id]);
    // Se devuelve el link de ingreso, no el de Daily: el de Daily se entrega recién
    // cuando el trabajador confirma que está en su domicilio.
    const notification=await invitationResult(creado.turnoId);
    res.json({ ok: true, turno_id: creado.turnoId, link_paciente: notification.link, correo_invitacion:notification.correo, estado: 'programado', hora, fecha });
  } catch (err) { fallo(res, err, { detalle: err.detalle }); }
});

// --- Informe de inasistencia ---
// Se emite junto con el acta cuando el trabajador no comparece. No contiene una evaluación
// clínica: deja constancia del turno, la tolerancia de 20 minutos y la falta de ingreso.
app.get('/api/turnos/:id/informe-inasistencia', authMedgrupOEmpresa, async (req, res) => {
  try {
    if (!await turnoVisiblePara(req.params.id,req)) return res.status(403).json({error:'No tenés acceso a este informe'});
    const turno = (await pool.query('SELECT * FROM turnos WHERE id=$1', [req.params.id])).rows[0];
    if (!turno) return res.status(404).json({ error: 'No encontrado' });
    const caso = (await pool.query('SELECT * FROM casos_ausentismo WHERE turno_id=$1 LIMIT 1', [req.params.id])).rows[0] || null;
    const eventos = (await pool.query('SELECT * FROM eventos_turno WHERE turno_id=$1 ORDER BY creado_en ASC',[turno.id])).rows;
    const evidencia = controlEvidence(turno,caso,eventos);
    if (evidencia.resultado !== 'inasistencia') return res.status(409).json({error:'No hay una inasistencia cerrada con registro de finalización'});
    const esLegacyAusentismo = /control\s+de\s+(ausentismo|licencia)/i.test(turno.tipo || '');
    if ((!caso && !esLegacyAusentismo) || (caso && caso.estado !== 'resuelto')) return res.status(400).json({ error: 'El informe se habilita al registrar la inasistencia' });
    const seSumo = await pool.query(`SELECT 1 FROM eventos_turno WHERE turno_id=$1 AND tipo='union_paciente' LIMIT 1`, [turno.id]);
    if (seSumo.rows.length) return res.status(409).json({ error: 'El trabajador sí compareció al control' });

    const fechaISO = turno.fecha instanceof Date
      ? `${turno.fecha.getFullYear()}-${String(turno.fecha.getMonth()+1).padStart(2,'0')}-${String(turno.fecha.getDate()).padStart(2,'0')}`
      : String(turno.fecha).split('T')[0];
    const fecha = new Date(fechaISO + 'T12:00:00Z').toLocaleDateString('es-AR', {day:'2-digit',month:'long',year:'numeric',timeZone:'UTC'});
    const fechaEmision = new Date().toLocaleDateString('es-AR', {day:'2-digit',month:'long',year:'numeric',timeZone:ZONA_ARG});
    const horaPactada = turno.hora || '—';
    const horaInicio = evidencia.desde ? evidencia.desde.toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,timeZone:ZONA_ARG}) : 'No registrada';
    const cierre = evidencia.hasta;
    const horaCierre = cierre ? cierre.toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit',hour12:false,timeZone:ZONA_ARG}) : '—';
    const control = turno.tipo || 'Control de ausentismo';
    const html = `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"/><title>Informe de inasistencia - ${escapeHtml(turno.paciente)}</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:Arial,Helvetica,sans-serif;color:#1a1916;padding:46px 52px;font-size:13px;line-height:1.7}.header{display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:16px;border-bottom:2px solid #3a6ea8;margin-bottom:18px}.logo-img{height:42px}h1{font-size:17px;margin-bottom:6px}.subt{font-size:11px;color:#5a5750;margin-bottom:18px}p{text-align:justify;margin-bottom:12px}.datos-box{background:#f4f7fb;border:1px solid #e6edf5;border-radius:9px;padding:14px 16px;margin:18px 0 22px;display:grid;grid-template-columns:1fr 1fr;gap:9px 20px}.label{color:#777;font-size:9.5px;text-transform:uppercase;letter-spacing:.5px}.value{font-weight:600}h2{font-size:12.5px;color:#2a5080;margin:18px 0 10px}.conclusion{background:#faedf1;border:1px solid #f0b8c8;border-radius:9px;padding:13px 16px;color:#7e2944}.firmas{margin-top:46px;border-top:1px solid #e8e4de;padding-top:20px;width:270px;text-align:center}.linea{height:28px;border-bottom:1px solid #222}.wm{margin-top:30px;text-align:center;color:#aaa;font-size:9px}@media print{body{padding:26px 32px}}</style></head><body>
<div class="header"><div style="display:flex;align-items:center;gap:11px"><img src="/logo.png" class="logo-img"/><div><div style="font-size:18px;font-weight:700;color:#3a6ea8">MEDGRUP</div><div style="font-size:9.5px;color:#c0365a;letter-spacing:1px;text-transform:uppercase">Servicio Médico Laboral</div></div></div><div style="text-align:right;font-size:10.5px;color:#5a5750">Tierra del Fuego<br>${fechaEmision}</div></div>
<h1>INFORME DE INASISTENCIA AL CONTROL</h1><div class="subt">Constancia de no comparecencia al control médico laboral</div>
<p>Se deja constancia de que el/la Sr./Sra. <strong>${escapeHtml(turno.paciente)}</strong>, perteneciente a <strong>${escapeHtml(turno.empresa||'—')}</strong>, se encontraba citado/a a un <strong>${control}</strong> mediante videollamada a través de la plataforma MEDGRUP.</p>
<div class="datos-box"><div><div class="label">Trabajador/a</div><div class="value">${escapeHtml(turno.paciente)}</div></div><div><div class="label">Empresa</div><div class="value">${escapeHtml(turno.empresa||'—')}</div></div><div><div class="label">Fecha del control</div><div class="value">${fecha}</div></div><div><div class="label">Hora pactada</div><div class="value">${horaPactada} hs</div></div><div><div class="label">Inicio del control</div><div class="value">${horaInicio} hs</div></div><div><div class="label">Tolerancia prevista</div><div class="value">20 minutos</div></div></div>
<h2>Constancia</h2><p>Primer ingreso médico registrado: <strong>${horaInicio}</strong>. Cierre registrado: <strong>${horaCierre} hs</strong>. Tiempo transcurrido entre ambos registros: <strong>${evidencia.esperaTexto}</strong>. La tolerancia prevista es de 20 minutos. No se registró la incorporación del/de la trabajador/a a la videollamada.</p>
<div class="conclusion"><strong>Conclusión:</strong> el/la trabajador/a ${escapeHtml(turno.paciente)} no se presentó al control médico laboral en la fecha y horario indicados. En consecuencia, no fue posible realizar la evaluación médica.</div>
<div class="firmas"><div class="linea"></div><strong>Profesional interviniente</strong><br><span style="font-size:11px;color:#666">MEDGRUP Servicio Médico Laboral</span></div>
<div class="wm">MEDGRUP Servicio Médico Laboral · Informe de inasistencia · ${turno.id}</div><script>window.onload=function(){window.print()}</script></body></html>`;
    return await sendDocument(req, res, html, 'informe-inasistencia-'+req.params.id+'.pdf');
  } catch (err) { fallo(res, err); }
});

// --- Cierre por inasistencia ---
app.post('/api/ausentismo/casos/:id/inasistencia', authMiddleware, async (req,res) => {
  try { res.json(await closeNoShow(pool,req.params.id,req.usuario,caso=>puedeVerCaso(caso,req))); }
  catch(e){res.status(e.status||500).json({error:e.status?e.message:'No se pudo cerrar el control'});}
});

// ===== SEGUIMIENTOS (pacientes crónicos / casos largos camino a junta) =====
// El legajo junta turnos y casos de ausentismo de una misma persona para que el médico vea
// de un vistazo por dónde pasó: consultas, dictámenes, informes y certificados en orden.
// Lo abre y lo cierra el admin. Cada médico ve los legajos donde atendió algo.

const ESTADOS_SEGUIMIENTO = ['en_seguimiento', 'derivado_junta', 'cerrado'];

// "IGARZABAL, Darío Maximiliano" y "Dario Maximiliano Igarzabal" son la misma persona:
// sin tildes, sin signos, sin títulos, y las palabras sin importar el orden.
function palabrasDelNombre(nombre) {
  return String(nombre || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/)
    .filter(p => p && !['dr', 'dra', 'sr', 'sra', 'de', 'del', 'la', 'los', 'y'].includes(p));
}
function claveNombre(nombre) { return palabrasDelNombre(nombre).sort().join(' '); }
function soloDigitos(dni) { const d = String(dni || '').replace(/\D/g, ''); return d.length >= 6 ? d : ''; }

// Un turno o caso nuevo de alguien que ya tiene legajo abierto se suma solo, pero únicamente
// si el nombre (o el DNI) coincide exacto: lo dudoso queda como sugerencia para el admin.
async function vincularASeguimientosAbiertos({ turnoId, casoId, nombre, dni }) {
  try {
    const clave = claveNombre(nombre), doc = soloDigitos(dni);
    if (!clave && !doc) return;
    const abiertos = await pool.query(`SELECT id, paciente_nombre, paciente_dni FROM seguimientos WHERE estado <> 'cerrado'`);
    for (const s of abiertos.rows) {
      const coincide = (clave && claveNombre(s.paciente_nombre) === clave) || (doc && soloDigitos(s.paciente_dni) === doc);
      if (!coincide) continue;
      await pool.query(
        `INSERT INTO seguimiento_vinculos (seguimiento_id, turno_id, caso_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [s.id, turnoId || null, casoId || null]);
    }
  } catch (err) { console.error('No se pudo vincular al seguimiento:', err.message); }
}

// Médico: ve el legajo si estuvo en alguno de sus turnos o lleva alguno de sus casos
const COND_SEG_DEL_MEDICO = `EXISTS (
  SELECT 1 FROM seguimiento_vinculos v LEFT JOIN casos_ausentismo c ON c.id = v.caso_id
  WHERE v.seguimiento_id = s.id AND (
    EXISTS (SELECT 1 FROM turno_medicos tm WHERE tm.medico_nombre = $1 AND tm.turno_id IN (v.turno_id, c.turno_id))
    OR c.profesional_id = $2::int))`;

async function seguimientoVisiblePara(segId, usuario) {
  if (usuario.rol === 'admin') {
    const r = await pool.query('SELECT * FROM seguimientos WHERE id=$1', [segId]);
    return r.rows[0] || null;
  }
  const r = await pool.query(`SELECT s.* FROM seguimientos s WHERE s.id=$3 AND ${COND_SEG_DEL_MEDICO}`,
    [usuario.nombre, await medicoDelUsuario(usuario), segId]);
  return r.rows[0] || null;
}

// Los turnos de un legajo: los vinculados directo y los de sus casos de ausentismo
async function turnosDeSeguimientos(ids) {
  const r = await pool.query(`
    SELECT DISTINCT v.seguimiento_id, t.id, t.fecha, t.hora, t.estado, t.tipo
    FROM seguimiento_vinculos v
    LEFT JOIN casos_ausentismo c ON c.id = v.caso_id
    JOIN turnos t ON t.id = COALESCE(v.turno_id, c.turno_id)
    WHERE v.seguimiento_id = ANY($1)`, [ids]);
  return r.rows;
}

function fechaLocal(d) {
  if (!d) return '';
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}
// Columna DATE: según el driver llega como medianoche local o UTC; leída en UTC da el mismo
// día en los dos casos (es lo mismo que hace la agenda con fecha.split('T')[0]).
function fechaDeColumna(d) {
  if (!d) return '';
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}
// El turno tiene fecha y hora sueltas; el resto de los hitos, un timestamp
function instanteTurno(t) {
  const [y, m, d] = fechaDeColumna(t.fecha).split('-').map(Number);
  const [hh, mm] = String(t.hora || '').split(':').map(Number);
  return new Date(y, m - 1, d, Number.isFinite(hh) ? hh : 12, Number.isFinite(mm) ? mm : 0);
}

// El legajo no interpreta como dictamen los antiguos valores automáticos del formulario.
function dictamenComoSeImprime(d, esAuditoria) {
  return {
    id: d.id, numero: d.numero, medico: d.medico, firmado: d.firmado,
    diagnostico: d.diagnostico_cie || d.diagnostico_desc || d.diagnostico || '',
    aptitud: null, aptitud_detalle: '', dias_reposo: null, derivacion: '',
    conclusion: d.conclusion || '', indicaciones: d.indicaciones || ''
  };
}

// Pacientes armados a partir de turnos y casos: el mismo nombre (escrito como sea) o el mismo
// DNI son la misma persona. Es lo que permite abrir un seguimiento eligiendo al paciente en
// vez de buscar y tildar sus registros uno por uno.
async function pacientesAgrupados() {
  const turnos = (await pool.query(`
    SELECT t.id, t.paciente, t.fecha, t.hora, t.tipo, t.empresa, t.estado,
           (SELECT d.paciente_dni FROM dictamenes d WHERE d.turno_id=t.id AND d.paciente_dni <> '' LIMIT 1) AS dni
    FROM turnos t`)).rows;
  const casos = (await pool.query(
    `SELECT id, trabajador_nombre, trabajador_dni, empresa_nombre, turno_id, creado_en FROM casos_ausentismo`)).rows;
  const turnoDeCaso = new Set(casos.map(c => c.turno_id).filter(Boolean));

  const registros = [
    ...casos.map(c => ({ caso: c.id, nombre: c.trabajador_nombre, dni: soloDigitos(c.trabajador_dni),
      fecha: fechaLocal(c.creado_en), empresa: c.empresa_nombre })),
    ...turnos.map(t => ({ turno: t.id, nombre: t.paciente, dni: soloDigitos(t.dni),
      fecha: fechaDeColumna(t.fecha), empresa: t.empresa, completado: t.estado === 'completado' })),
  ].map(r => ({ ...r, clave: claveNombre(r.nombre) })).filter(r => r.clave || r.dni);

  // Mismo nombre o mismo DNI = misma persona, y es transitivo: el caso trae el DNI, el turno
  // con ese DNI trae el nombre completo, y el turno nuevo sin DNI entra por ese nombre.
  const padre = new Map();
  const raiz = x => { while (padre.get(x) !== x) { padre.set(x, padre.get(padre.get(x))); x = padre.get(x); } return x; };
  const nodo = x => { if (!padre.has(x)) padre.set(x, x); return x; };
  const unir = (a, b) => padre.set(raiz(a), raiz(b));
  for (const r of registros) {
    const n = r.clave ? nodo('n:' + r.clave) : null, d = r.dni ? nodo('d:' + r.dni) : null;
    if (n && d) unir(n, d);
  }

  const grupos = new Map();
  for (const r of registros) {
    const k = raiz(r.clave ? 'n:' + r.clave : 'd:' + r.dni);
    if (!grupos.has(k)) grupos.set(k, { claves: new Set(), nombres: [], dnis: [], empresas: [], turnos: [], casos: [], consultas: 0, pendientes: 0, ultima: '' });
    const g = grupos.get(k);
    if (r.clave) g.claves.add(r.clave);
    if (r.dni) g.dnis.push([r.fecha, r.dni]);
    g.nombres.push([r.fecha, r.nombre]);
    if (r.empresa) g.empresas.push([r.fecha, r.empresa]);
    if (r.caso) g.casos.push(r.caso);
    // El turno de un caso entra con el caso (que además trae certificados e informes)
    if (r.turno && !turnoDeCaso.has(r.turno)) g.turnos.push(r.turno);
    if (r.completado) g.consultas++;
    else if (r.turno) g.pendientes++;
    if (r.fecha > g.ultima) g.ultima = r.fecha;
  }
  const masReciente = xs => [...xs].sort((a, b) => b[0].localeCompare(a[0]))[0]?.[1] || '';
  return [...grupos.values()].map(g => ({
    claves: [...g.claves], nombre: masReciente(g.nombres), dni: masReciente(g.dnis), empresa: masReciente(g.empresas),
    turnos: g.turnos, casos: g.casos, consultas: g.consultas, pendientes: g.pendientes, ultima: g.ultima
  }));
}

// Buscador del alta: por nombre (cualquier orden, sin tildes) o DNI. Sin texto devuelve los
// pacientes con movimiento más reciente, para poder elegir sin escribir. Con turno_id devuelve
// el paciente de ese turno (el "Iniciar seguimiento" de la agenda).
app.get('/api/seguimientos/pacientes', adminMiddleware, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    let lista = await pacientesAgrupados();
    if (req.query.turno_id) {
      const t = await pool.query('SELECT paciente FROM turnos WHERE id=$1', [req.query.turno_id]);
      const caso = await pool.query('SELECT id FROM casos_ausentismo WHERE turno_id=$1 LIMIT 1', [req.query.turno_id]);
      lista = lista.filter(p => p.turnos.includes(req.query.turno_id) || (caso.rows[0] && p.casos.includes(caso.rows[0].id)) ||
        (t.rows[0] && p.claves.includes(claveNombre(t.rows[0].paciente))));
    } else if (q) {
      const palabras = palabrasDelNombre(q), doc = q.replace(/\D/g, '');
      lista = lista.filter(p => {
        if (doc.length >= 4 && p.dni.includes(doc)) return true;
        return palabras.length && p.claves.some(c => { const suyas = c.split(' ');
          return palabras.every(w => suyas.some(s => s.startsWith(w))); });
      });
    }
    lista.sort((a, b) => b.ultima.localeCompare(a.ultima));
    lista = lista.slice(0, q || req.query.turno_id ? 20 : 8);

    // ¿Ya tiene legajo? Por vínculo, por nombre o por DNI
    const segs = (await pool.query('SELECT id, paciente_nombre, paciente_dni, estado FROM seguimientos')).rows;
    const vincs = (await pool.query('SELECT seguimiento_id, turno_id, caso_id FROM seguimiento_vinculos')).rows;
    const vacio = s => !vincs.some(v => v.seguimiento_id === s.id);
    // Un legajo abierto a mano con poco dato ("Zuñiga") y todavía sin registros es de este
    // paciente si todas sus palabras están en el nombre: al elegirlo se completa ese legajo
    // en vez de abrir otro. Con registros ya cargados, solo vale el nombre completo o el DNI.
    const contenido = (s, p) => { const w = palabrasDelNombre(s.paciente_nombre);
      return w.length && p.claves.some(c => w.every(x => c.split(' ').includes(x))); };
    for (const p of lista) {
      const s = segs.find(s => p.claves.includes(claveNombre(s.paciente_nombre)) || (p.dni && soloDigitos(s.paciente_dni) === p.dni)) ||
        segs.find(s => vincs.some(v => v.seguimiento_id === s.id && (p.turnos.includes(v.turno_id) || p.casos.includes(v.caso_id)))) ||
        segs.find(s => s.estado !== 'cerrado' && vacio(s) && contenido(s, p));
      p.seguimiento = s ? { id: s.id, estado: s.estado, vacio: vacio(s) } : null;
    }
    res.json({ ok: true, pacientes: lista });
  } catch (err) { fallo(res, err); }
});

app.get('/api/seguimientos', authMiddleware, async (req, res) => {
  try {
    const esAdmin = req.usuario.rol === 'admin';
    const segs = esAdmin
      ? (await pool.query('SELECT s.* FROM seguimientos s ORDER BY s.creado_en DESC')).rows
      : (await pool.query(`SELECT s.* FROM seguimientos s WHERE ${COND_SEG_DEL_MEDICO} ORDER BY s.creado_en DESC`,
          [req.usuario.nombre, await medicoDelUsuario(req.usuario)])).rows;
    if (!segs.length) return res.json({ ok: true, seguimientos: [] });

    const ids = segs.map(s => s.id);
    const turnos = await turnosDeSeguimientos(ids);
    const casos = (await pool.query(
      `SELECT seguimiento_id, COUNT(*) AS n FROM seguimiento_vinculos WHERE caso_id IS NOT NULL AND seguimiento_id = ANY($1) GROUP BY seguimiento_id`, [ids])).rows;
    const hoy = fechaLocal(new Date());

    res.json({ ok: true, seguimientos: segs.map(s => {
      const propios = turnos.filter(t => t.seguimiento_id === s.id);
      const hechos = propios.filter(t => t.estado === 'completado').sort((a, b) => instanteTurno(b) - instanteTurno(a));
      const proximos = propios.filter(t => t.estado !== 'completado' && fechaDeColumna(t.fecha) >= hoy).sort((a, b) => instanteTurno(a) - instanteTurno(b));
      return { ...s,
        consultas: hechos.length,
        casos: Number(casos.find(c => c.seguimiento_id === s.id)?.n || 0),
        ultima_consulta: hechos[0] ? { fecha: fechaDeColumna(hechos[0].fecha), hora: hechos[0].hora, tipo: hechos[0].tipo } : null,
        proximo_turno: proximos[0] ? { id: proximos[0].id, fecha: fechaDeColumna(proximos[0].fecha), hora: proximos[0].hora, tipo: proximos[0].tipo } : null };
    }) });
  } catch (err) { fallo(res, err); }
});

// Para la agenda: qué turnos son de un paciente en seguimiento (para marcarlos). Solo se
// devuelven los turnos que el usuario ya ve en su agenda.
app.get('/api/seguimientos/turnos', authMiddleware, async (req, res) => {
  try {
    const esAdmin = req.usuario.rol === 'admin';
    const r = await pool.query(`
      SELECT DISTINCT COALESCE(v.turno_id, c.turno_id) AS turno_id, s.id AS seguimiento_id, s.estado
      FROM seguimiento_vinculos v
      JOIN seguimientos s ON s.id = v.seguimiento_id
      LEFT JOIN casos_ausentismo c ON c.id = v.caso_id
      WHERE COALESCE(v.turno_id, c.turno_id) IS NOT NULL
      ${esAdmin ? '' : 'AND EXISTS (SELECT 1 FROM turno_medicos tm WHERE tm.turno_id = COALESCE(v.turno_id, c.turno_id) AND tm.medico_nombre = $1)'}`,
      esAdmin ? [] : [req.usuario.nombre]);
    res.json({ ok: true, turnos: r.rows });
  } catch (err) { fallo(res, err); }
});

// Turnos y casos que podrían ser de este paciente y todavía no están en el legajo.
// Va por DNI y por nombre (al menos dos palabras en común, o el mismo apellido adelante):
// es una sugerencia, el admin decide.
app.get('/api/seguimientos/sugerencias', adminMiddleware, async (req, res) => {
  try {
    let { nombre, dni, seguimiento_id } = req.query;
    if (seguimiento_id) {
      const s = await pool.query('SELECT paciente_nombre, paciente_dni FROM seguimientos WHERE id=$1', [seguimiento_id]);
      if (!s.rows.length) return res.status(404).json({ error: 'Seguimiento no encontrado' });
      nombre = nombre || s.rows[0].paciente_nombre; dni = dni || s.rows[0].paciente_dni;
    }
    const buscadas = palabrasDelNombre(nombre), doc = soloDigitos(dni);
    if (!buscadas.length && !doc) return res.json({ ok: true, turnos: [], casos: [] });

    const yaVinc = seguimiento_id
      ? (await pool.query('SELECT turno_id, caso_id FROM seguimiento_vinculos WHERE seguimiento_id=$1', [seguimiento_id])).rows
      : [];
    const turnosVinc = new Set(yaVinc.map(v => v.turno_id).filter(Boolean));
    const casosVinc = new Set(yaVinc.map(v => v.caso_id).filter(Boolean));

    const parecido = (otroNombre, otroDni) => {
      if (doc && soloDigitos(otroDni) === doc) return 'Mismo DNI';
      const otras = palabrasDelNombre(otroNombre);
      const comunes = otras.filter(p => buscadas.includes(p)).length;
      if (comunes >= 2 || (comunes && comunes === Math.min(otras.length, buscadas.length))) return 'Mismo nombre';
      if (comunes === 1 && otras[0] && otras[0] === buscadas[0] && otras[0].length >= 4) return 'Mismo apellido';
      return null;
    };

    const casos = (await pool.query(
      `SELECT id, trabajador_nombre, trabajador_dni, empresa_nombre, tipo_control, estado, turno_id, creado_en
       FROM casos_ausentismo ORDER BY creado_en DESC`)).rows;
    const casosSug = casos.filter(c => !casosVinc.has(c.id))
      .map(c => ({ ...c, motivo_sugerencia: parecido(c.trabajador_nombre, c.trabajador_dni) }))
      .filter(c => c.motivo_sugerencia);
    // El turno de un caso entra con el caso (que además trae los certificados)
    const turnosDeCasos = new Set(casos.filter(c => c.turno_id).map(c => c.turno_id));

    const turnos = (await pool.query(`
      SELECT t.id, t.paciente, t.fecha, t.hora, t.tipo, t.empresa, t.estado,
             (SELECT d.paciente_dni FROM dictamenes d WHERE d.turno_id=t.id AND d.paciente_dni <> '' LIMIT 1) AS dni
      FROM turnos t ORDER BY t.fecha DESC, t.hora DESC`)).rows;
    const turnosSug = turnos.filter(t => !turnosVinc.has(t.id) && !turnosDeCasos.has(t.id))
      .map(t => ({ ...t, fecha: fechaDeColumna(t.fecha), motivo_sugerencia: parecido(t.paciente, t.dni) }))
      .filter(t => t.motivo_sugerencia);

    res.json({ ok: true, turnos: turnosSug.slice(0, 50), casos: casosSug.slice(0, 50) });
  } catch (err) { fallo(res, err); }
});

app.post('/api/seguimientos', adminMiddleware, async (req, res) => {
  const { paciente_nombre, paciente_dni, empresa, diagnostico, notas, turnos = [], casos = [] } = req.body;
  if (!paciente_nombre || !paciente_nombre.trim()) return res.status(400).json({ error: 'Falta el nombre del paciente' });
  try {
    const r = await pool.query(
      `INSERT INTO seguimientos (paciente_nombre, paciente_dni, empresa, diagnostico, notas, creado_por)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [paciente_nombre.trim(), (paciente_dni || '').trim(), (empresa || '').trim(), diagnostico || '', notas || '', req.usuario.nombre]);
    const id = r.rows[0].id;
    for (const t of turnos) await pool.query(
      'INSERT INTO seguimiento_vinculos (seguimiento_id, turno_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, t]);
    for (const c of casos) await pool.query(
      'INSERT INTO seguimiento_vinculos (seguimiento_id, caso_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, c]);
    res.json({ ok: true, id });
  } catch (err) { fallo(res, err); }
});

app.patch('/api/seguimientos/:id', adminMiddleware, async (req, res) => {
  const { paciente_nombre, paciente_dni, empresa, diagnostico, notas, estado } = req.body;
  if (estado && !ESTADOS_SEGUIMIENTO.includes(estado)) return res.status(400).json({ error: 'Estado desconocido' });
  try {
    const r = await pool.query(`
      UPDATE seguimientos SET
        paciente_nombre = COALESCE($1, paciente_nombre), paciente_dni = COALESCE($2, paciente_dni),
        empresa = COALESCE($3, empresa), diagnostico = COALESCE($4, diagnostico), notas = COALESCE($5, notas),
        estado = COALESCE($6::varchar, estado),
        cerrado_en = CASE WHEN $6::varchar = 'cerrado' THEN COALESCE(cerrado_en, NOW())
                          WHEN $6::varchar IS NOT NULL THEN NULL ELSE cerrado_en END
      WHERE id = $7 RETURNING id`,
      [paciente_nombre?.trim() || null, paciente_dni ?? null, empresa ?? null, diagnostico ?? null, notas ?? null,
       estado || null, req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Seguimiento no encontrado' });
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// Borra el legajo, no los turnos ni los casos: esos siguen viviendo en la agenda y en ausentismo
app.delete('/api/seguimientos/:id', adminMiddleware, async (req, res) => {
  try {
    const r = await pool.query('DELETE FROM seguimientos WHERE id=$1 RETURNING paciente_nombre', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Seguimiento no encontrado' });
    res.json({ ok: true, paciente: r.rows[0].paciente_nombre });
  } catch (err) { fallo(res, err); }
});

app.post('/api/seguimientos/:id/vinculos', adminMiddleware, async (req, res) => {
  const { turno_id, caso_id } = req.body;
  if (!!turno_id === !!caso_id) return res.status(400).json({ error: 'Indicá un turno o un caso' });
  try {
    await pool.query(
      'INSERT INTO seguimiento_vinculos (seguimiento_id, turno_id, caso_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [req.params.id, turno_id || null, caso_id || null]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

app.delete('/api/seguimientos/:id/vinculos/:vinculoId', adminMiddleware, async (req, res) => {
  try {
    await pool.query('DELETE FROM seguimiento_vinculos WHERE id=$1 AND seguimiento_id=$2', [req.params.vinculoId, req.params.id]);
    res.json({ ok: true });
  } catch (err) { fallo(res, err); }
});

// --- La historia del legajo: todos los hitos de sus turnos y casos, en orden ---
// La usa la pantalla y también el resumen con IA, que tiene que partir de los mismos datos.
async function armarLegajo(seg) {
    const vinculos = (await pool.query('SELECT * FROM seguimiento_vinculos WHERE seguimiento_id=$1', [seg.id])).rows;
    const casoIds = vinculos.map(v => v.caso_id).filter(Boolean);
    const casos = casoIds.length ? (await pool.query(
      `SELECT c.*, m.nombre AS profesional_nombre FROM casos_ausentismo c
       LEFT JOIN medicos m ON m.id = c.profesional_id WHERE c.id = ANY($1)`, [casoIds])).rows : [];
    const turnoIds = [...new Set([...vinculos.map(v => v.turno_id), ...casos.map(c => c.turno_id)].filter(Boolean))];

    const turnos = turnoIds.length ? (await pool.query(`
      SELECT t.id, t.paciente, t.fecha, t.hora, t.tipo, t.empresa, t.estado, t.modalidad, t.motivo,
             t.diagnostico_previo, t.dias_reposo_previo, t.medico_tratante,
             COALESCE(array_agg(tm.medico_nombre) FILTER (WHERE tm.medico_nombre IS NOT NULL), '{}') AS medicos,
             EXISTS (SELECT 1 FROM eventos_turno e WHERE e.turno_id=t.id AND e.tipo='union_paciente') AS paciente_ingreso
      FROM turnos t LEFT JOIN turno_medicos tm ON tm.turno_id = t.id
      WHERE t.id = ANY($1) GROUP BY t.id`, [turnoIds])).rows : [];
    const dictamenes = turnoIds.length ? (await pool.query(`
      SELECT id, numero, turno_id, medico, fecha_consulta, diagnostico, diagnostico_desc, diagnostico_cie,
             aptitud, aptitud_texto, dias_reposo, derivacion, conclusion, indicaciones, sin_aptitud,
             (pdf_firmado IS NOT NULL) AS firmado, creado_en
      FROM dictamenes WHERE turno_id = ANY($1) ORDER BY creado_en ASC`, [turnoIds])).rows : [];
    // Los controles de ausentismo salen con el formato corto de auditoría, que no dictamina
    // aptitud: hay que saberlo aunque el caso no esté vinculado al legajo.
    const turnosAuditoria = new Set(turnoIds.length ? (await pool.query(
      `SELECT turno_id FROM casos_ausentismo WHERE turno_id = ANY($1) AND COALESCE(tipo_control,'ausentismo')='ausentismo'`,
      [turnoIds])).rows.map(r => r.turno_id) : []);
    const vistas = new Map(dictamenes.map(d => [d.id, dictamenComoSeImprime(d, turnosAuditoria.has(d.turno_id))]));
    const informes = (casoIds.length || turnoIds.length) ? (await pool.query(`
      SELECT id, caso_id, turno_id, titulo, nombre_archivo, tipo_mime, subido_por, creado_en
      FROM informes_ausentismo WHERE caso_id = ANY($1::int[]) OR turno_id = ANY($2::varchar[])`, [casoIds, turnoIds])).rows : [];
    const certificados = casoIds.length ? (await pool.query(`
      SELECT id, caso_id, nombre_archivo, tipo_mime, subido_por, creado_en
      FROM certificados_ausentismo WHERE caso_id = ANY($1)`, [casoIds])).rows : [];
    const ingresos = casoIds.length ? (await pool.query(`
      SELECT caso_id, resultado, distancia_metros, creado_en
      FROM ingresos_ubicacion WHERE caso_id = ANY($1) ORDER BY creado_en ASC`, [casoIds])).rows : [];

    const hitos = [];
    const casoDelTurno = id => casos.find(c => c.turno_id === id);

    hitos.push({ tipo: 'legajo', instante: seg.creado_en, titulo: 'Se abrió el seguimiento',
      detalle: seg.creado_por ? `Por ${seg.creado_por}` : '' });
    if (seg.cerrado_en) hitos.push({ tipo: 'legajo', instante: seg.cerrado_en, titulo: 'Se cerró el seguimiento' });

    for (const c of casos) {
      hitos.push({ tipo: 'caso', instante: c.creado_en, caso_id: c.id,
        titulo: c.tipo_control === 'examen_periodico' ? 'Pedido de seguimiento por examen periódico' : 'Pedido de control de ausentismo',
        detalle: c.motivo || '', extra: c.documentacion || '', empresa: c.empresa_nombre, profesional: c.profesional_nombre || '' });
      const deEste = ingresos.filter(i => i.caso_id === c.id);
      const aceptado = deEste.find(i => i.resultado === 'aceptado');
      const rechazos = deEste.filter(i => i.resultado !== 'aceptado').length;
      if (aceptado) hitos.push({ tipo: 'control', instante: aceptado.creado_en, caso_id: c.id,
        titulo: 'Ubicación verificada en el domicilio',
        detalle: `${aceptado.distancia_metros != null ? `A ${Math.round(aceptado.distancia_metros)} m del domicilio declarado` : 'Dentro del radio'}${rechazos ? ` · ${rechazos} intento(s) rechazado(s)` : ''}` });
      else if (rechazos) hitos.push({ tipo: 'control', instante: deEste[deEste.length - 1].creado_en, caso_id: c.id, alerta: true,
        titulo: 'No se pudo verificar la ubicación', detalle: `${rechazos} intento(s) fuera del domicilio o sin permiso de ubicación` });
    }

    for (const t of turnos) {
      const dics = dictamenes.filter(d => d.turno_id === t.id);
      const caso = casoDelTurno(t.id);
      const noVino = t.estado === 'completado' && !t.paciente_ingreso && !dics.length &&
        ((caso && caso.estado === 'resuelto') || /^Control de licencia/i.test(t.tipo || ''));
      hitos.push({ tipo: noVino ? 'inasistencia' : 'turno', instante: instanteTurno(t), turno_id: t.id,
        fecha: fechaDeColumna(t.fecha), hora: t.hora, estado: t.estado, titulo: t.tipo || 'Consulta',
        medicos: t.medicos, modalidad: t.modalidad, motivo: t.motivo,
        previo: { diagnostico: t.diagnostico_previo, dias_reposo: t.dias_reposo_previo, medico_tratante: t.medico_tratante },
        alerta: noVino,
        dictamenes: dics.map(d => vistas.get(d.id)) });
    }

    for (const i of informes) hitos.push({ tipo: 'informe', instante: i.creado_en, informe_id: i.id,
      titulo: i.titulo || i.nombre_archivo, detalle: i.subido_por ? `Subido por ${i.subido_por}` : '', archivo: i.nombre_archivo });
    for (const c of certificados) hitos.push({ tipo: 'certificado', instante: c.creado_en, certificado_id: c.id,
      titulo: c.nombre_archivo, detalle: c.subido_por ? `Subido por ${c.subido_por}` : '' });

    hitos.sort((a, b) => new Date(a.instante) - new Date(b.instante));

    // Resumen: lo que el médico quiere saber antes de leer el detalle. El reposo de una junta
    // viene en varios dictámenes del mismo turno, así que se toma uno por turno.
    const consultas = turnos.filter(t => t.estado === 'completado').sort((a, b) => instanteTurno(a) - instanteTurno(b));
    // Solo cuentan los turnos donde algún dictamen indicó reposo de verdad (no "sin aptitud")
    const reposoPorTurno = consultas
      .map(t => dictamenes.filter(d => d.turno_id === t.id).map(d => vistas.get(d.id).dias_reposo).filter(x => x != null))
      .filter(xs => xs.length).map(xs => Math.max(...xs));
    const vistasOrden = [...dictamenes].sort((a, b) => new Date(a.creado_en) - new Date(b.creado_en)).map(d => vistas.get(d.id)).reverse();
    const ultimoConDx = vistasOrden.find(v => v.diagnostico);
    const ultimoConApt = vistasOrden.find(v => v.aptitud);
    const hoy = fechaLocal(new Date());
    const proximo = turnos.filter(t => t.estado !== 'completado' && fechaDeColumna(t.fecha) >= hoy)
      .sort((a, b) => instanteTurno(a) - instanteTurno(b))[0];

    return { seguimiento: seg, hitos,
      vinculos: vinculos.map(v => {
        const t = turnos.find(x => x.id === v.turno_id), c = casos.find(x => x.id === v.caso_id);
        return { id: v.id, turno_id: v.turno_id, caso_id: v.caso_id,
          texto: t ? `${t.tipo || 'Turno'} · ${fechaDeColumna(t.fecha).split('-').reverse().join('/')} · ${t.paciente}`
               : c ? `Caso de ausentismo #${c.id} · ${c.trabajador_nombre} · ${c.empresa_nombre}` : 'Registro borrado' };
      }),
      resumen: {
        consultas: consultas.length,
        primera: consultas[0] ? fechaDeColumna(consultas[0].fecha) : null,
        ultima: consultas.length ? fechaDeColumna(consultas[consultas.length - 1].fecha) : null,
        dias_reposo_total: reposoPorTurno.length ? reposoPorTurno.reduce((a, b) => a + b, 0) : null,
        ultimo_reposo: reposoPorTurno.length ? reposoPorTurno[reposoPorTurno.length - 1] : null,
        ultimo_diagnostico: ultimoConDx ? ultimoConDx.diagnostico : null,
        ultima_aptitud: ultimoConApt ? ultimoConApt.aptitud : null,
        ultima_aptitud_detalle: ultimoConApt ? ultimoConApt.aptitud_detalle : '',
        certificados: certificados.length, informes: informes.length,
        inasistencias: hitos.filter(h => h.tipo === 'inasistencia').length,
        proximo_turno: proximo ? { id: proximo.id, fecha: fechaDeColumna(proximo.fecha), hora: proximo.hora, tipo: proximo.tipo } : null
      } };
}

app.get('/api/seguimientos/:id', authMiddleware, async (req, res) => {
  try {
    const seg = await seguimientoVisiblePara(req.params.id, req.usuario);
    if (!seg) return res.status(404).json({ error: 'Seguimiento no encontrado' });
    const legajo = await armarLegajo(seg);
    // Lo que la IA ya leyó de cada certificado e informe adjunto: la pantalla lo muestra
    // sin tener que pedirlo aparte, y sabe qué falta leer.
    legajo.lecturas = await lecturasDelLegajo(legajo.hitos);
    legajo.resumen_ia = seg.resumen_ia ? { texto: seg.resumen_ia, generado_en: seg.resumen_ia_en,
      desactualizado: seg.resumen_ia_firma !== firmaDelLegajo(legajo) } : null;
    delete legajo.seguimiento.resumen_ia;
    res.json({ ok: true, ...legajo });
  } catch (err) { fallo(res, err); }
});

// Archivos del legajo. Los endpoints de ausentismo solo se los dan al profesional del caso;
// acá alcanza con poder ver el legajo y que el archivo sea de algo vinculado a él.
app.get('/api/seguimientos/:id/archivo/:clase/:archivoId', authMiddleware, async (req, res) => {
  try {
    const seg = await seguimientoVisiblePara(req.params.id, req.usuario);
    if (!seg) return res.status(404).json({ error: 'Seguimiento no encontrado' });
    const tabla = { certificado: 'certificados_ausentismo', informe: 'informes_ausentismo' }[req.params.clase];
    if (!tabla) return res.status(400).json({ error: 'Tipo de archivo desconocido' });
    const r = await pool.query(`SELECT * FROM ${tabla} WHERE id=$1`, [req.params.archivoId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Archivo no encontrado' });
    const a = r.rows[0];
    const pertenece = await pool.query(`
      SELECT 1 FROM seguimiento_vinculos v LEFT JOIN casos_ausentismo c ON c.id = v.caso_id
      WHERE v.seguimiento_id = $1 AND (v.caso_id = $2::int OR $3::varchar IN (v.turno_id, c.turno_id)) LIMIT 1`,
      [seg.id, a.caso_id || null, a.turno_id || null]);
    if (!pertenece.rows.length) return res.status(403).json({ error: 'Ese archivo no es de este seguimiento' });
    res.setHeader('Content-Type', a.tipo_mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${(a.nombre_archivo || 'archivo').replace(/"/g, '')}"`);
    res.send(Buffer.from(a.archivo_base64, 'base64'));
  } catch (err) { fallo(res, err); }
});

// ===== IA DEL LEGAJO =====
// Los certificados e informes adjuntos llegan como PDF o foto: para mostrar qué dice cada uno
// —y para el resumen del caso— hay que leerlos. Cada archivo se lee una sola vez y la lectura
// queda guardada; el resumen también, y se marca desactualizado cuando entra algo nuevo.
const Anthropic = require('@anthropic-ai/sdk');
const claude = ANTHROPIC_API_KEY ? new Anthropic({ apiKey: ANTHROPIC_API_KEY }) : null;
const MODELO_LEGAJO = 'claude-opus-5-5';

async function preguntarAlModelo({ system, content, esquema, effort }) {
  if (!claude) throw new Error('La IA no está configurada (falta ANTHROPIC_API_KEY en Railway).');
  const resp = await claude.beta.messages.create({
    model: MODELO_LEGAJO,
    max_tokens: 16000,
    system,
    messages: [{ role: 'user', content }],
    output_config: { effort, ...(esquema ? { format: { type: 'json_schema', schema: esquema } } : {}) },
    // Si un clasificador de seguridad rechaza el pedido, la API lo reintenta sola con el
    // modelo recomendado para ese caso, en vez de devolver el rechazo.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default'
  }, { timeout: IA_TIMEOUT_MS });
  if (resp.stop_reason === 'refusal') throw new Error('La IA no pudo procesar este documento.');
  if (resp.stop_reason === 'max_tokens') throw new Error('La respuesta de la IA quedó cortada.');
  const texto = resp.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
  return esquema ? JSON.parse(texto) : texto;
}

const textoONulo = descripcion => ({ anyOf: [{ type: 'string' }, { type: 'null' }], description: descripcion });
const ESQUEMA_LECTURA = {
  type: 'object', additionalProperties: false,
  required: ['tipo_documento', 'fecha_emision', 'profesional', 'especialidad', 'institucion', 'diagnostico',
    'dias_reposo', 'reposo_desde', 'reposo_hasta', 'indicaciones', 'resumen', 'legible'],
  properties: {
    tipo_documento: { type: 'string', enum: ['certificado', 'informe', 'estudio', 'alta', 'otro'] },
    fecha_emision: textoONulo('Fecha en que se emitió el documento, AAAA-MM-DD'),
    profesional: textoONulo('Nombre del profesional que lo firma'),
    especialidad: textoONulo('Especialidad del profesional'),
    institucion: textoONulo('Clínica, hospital o institución'),
    diagnostico: textoONulo('Diagnóstico tal como figura, con código CIE si lo tiene'),
    dias_reposo: { anyOf: [{ type: 'integer' }, { type: 'null' }], description: 'Días de reposo indicados' },
    reposo_desde: textoONulo('Inicio del reposo, AAAA-MM-DD'),
    reposo_hasta: textoONulo('Fin del reposo, AAAA-MM-DD'),
    indicaciones: textoONulo('Indicaciones o tratamiento, breve'),
    resumen: { type: 'string', description: 'Qué dice el documento, en una o dos oraciones' },
    legible: { type: 'boolean', description: 'false si no se puede leer con seguridad' }
  }
};
const SISTEMA_LECTURA = `Leés documentación médica que presentan trabajadores en un servicio de medicina laboral argentino (certificados, informes, estudios, altas). Extraé solo lo que figura en el documento: si un dato no aparece o no se lee con seguridad, devolvé null. No completes ni deduzcas datos. Escribí en español. Las fechas argentinas vienen como día/mes/año: convertilas a AAAA-MM-DD.`;

// Qué hay para leer en el legajo y qué ya se leyó
function archivosDelLegajo(hitos) {
  return hitos.filter(h => h.tipo === 'certificado' || h.tipo === 'informe')
    .map(h => ({ clase: h.tipo, id: h.certificado_id || h.informe_id }));
}
async function lecturasDelLegajo(hitos) {
  const archivos = archivosDelLegajo(hitos);
  if (!archivos.length) return [];
  const r = await pool.query(
    `SELECT clase, archivo_id, datos, creado_en FROM lecturas_ia
     WHERE (clase, archivo_id) IN (SELECT * FROM unnest($1::varchar[], $2::int[]))`,
    [archivos.map(a => a.clase), archivos.map(a => a.id)]);
  return r.rows.map(x => ({ clase: x.clase, id: x.archivo_id, datos: x.datos, leido_en: x.creado_en }));
}

async function leerArchivo(clase, id) {
  const tabla = clase === 'certificado' ? 'certificados_ausentismo' : 'informes_ausentismo';
  const r = await pool.query(`SELECT * FROM ${tabla} WHERE id=$1`, [id]);
  if (!r.rows.length) throw new Error('Archivo no encontrado');
  const a = r.rows[0];
  const mime = (a.tipo_mime || '').toLowerCase();
  let bloque;
  if (mime === 'application/pdf' || /\.pdf$/i.test(a.nombre_archivo)) {
    bloque = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: a.archivo_base64 } };
  } else if (['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mime)) {
    bloque = { type: 'image', source: { type: 'base64', media_type: mime, data: a.archivo_base64 } };
  } else {
    throw new Error('Formato que la IA no puede leer');
  }
  const datos = await preguntarAlModelo({
    system: SISTEMA_LECTURA, esquema: ESQUEMA_LECTURA, effort: 'low',
    content: [bloque, { type: 'text', text:
      `${clase === 'certificado' ? 'Certificado presentado por el trabajador' : 'Informe adjuntado al legajo'}` +
      ` (archivo "${a.nombre_archivo}", subido el ${fechaLocal(a.creado_en)}). Extraé sus datos.` }]
  });
  await pool.query(
    `INSERT INTO lecturas_ia (clase, archivo_id, datos, modelo) VALUES ($1,$2,$3,$4)
     ON CONFLICT (clase, archivo_id) DO UPDATE SET datos=EXCLUDED.datos, modelo=EXCLUDED.modelo, creado_en=NOW()`,
    [clase, id, JSON.stringify(datos), MODELO_LEGAJO]);
  return datos;
}

// Lee lo que falta, de a tres por vez. Un archivo que falla no frena a los demás: vuelve con su
// error y se reintenta la próxima vez.
async function leerPendientes(hitos) {
  const hechas = await lecturasDelLegajo(hitos);
  const pendientes = archivosDelLegajo(hitos).filter(a => !hechas.some(h => h.clase === a.clase && h.id === a.id));
  const errores = [];
  for (let i = 0; i < pendientes.length; i += 3) {
    await Promise.all(pendientes.slice(i, i + 3).map(a => leerArchivo(a.clase, a.id).catch(err => {
      console.error(`IA: no se pudo leer ${a.clase} ${a.id}:`, err.message);
      errores.push({ clase: a.clase, id: a.id, error: err.message });
    })));
  }
  return { lecturas: await lecturasDelLegajo(hitos), errores };
}

app.post('/api/seguimientos/:id/lecturas', authMiddleware, async (req, res) => {
  try {
    const seg = await seguimientoVisiblePara(req.params.id, req.usuario);
    if (!seg) return res.status(404).json({ error: 'Seguimiento no encontrado' });
    const { hitos } = await armarLegajo(seg);
    res.json({ ok: true, ...(await leerPendientes(hitos)) });
  } catch (err) { fallo(res, err); }
});

// El resumen se rehace solo si cambió algo que lo alimenta: qué hitos hay (y sus dictámenes),
// los datos del legajo y las lecturas. La firma es eso mismo, comprimido.
function firmaDelLegajo(legajo) {
  const s = legajo.seguimiento;
  const base = JSON.stringify([s.paciente_nombre, s.diagnostico, s.notas,
    legajo.hitos.map(h => [h.tipo, h.turno_id || h.caso_id || h.informe_id || h.certificado_id || '', h.estado || '',
      (h.dictamenes || []).map(d => d.id)])]);
  return crypto.createHash('sha256').update(base).digest('hex').slice(0, 32);
}

function textoParaResumen(legajo, lecturas) {
  const s = legajo.seguimiento, lineas = [];
  lineas.push(`Paciente: ${s.paciente_nombre}${s.paciente_dni ? ` (DNI ${s.paciente_dni})` : ''}${s.empresa ? `, empresa ${s.empresa}` : ''}.`);
  if (s.diagnostico) lineas.push(`Motivo del seguimiento: ${s.diagnostico}`);
  if (s.notas) lineas.push(`Notas del equipo: ${s.notas}`);
  lineas.push(`Seguimiento abierto el ${fechaLocal(s.creado_en)}. Estado: ${s.estado}. Hoy es ${fechaLocal(new Date())}.`, '');
  const lectura = (clase, id) => lecturas.find(l => l.clase === clase && l.id === id)?.datos;
  for (const h of legajo.hitos) {
    const cuando = h.fecha ? `${h.fecha} ${h.hora || ''}`.trim() : fechaLocal(h.instante);
    if (h.tipo === 'turno' || h.tipo === 'inasistencia') {
      lineas.push(`[${cuando}] ${h.estado === 'completado' ? 'Consulta' : 'Turno programado'}: ${h.titulo}${(h.medicos || []).length ? ` con ${h.medicos.join(', ')}` : ''}.${h.tipo === 'inasistencia' ? ' El paciente NO se presentó.' : ''}`);
      const p = h.previo || {};
      if (p.diagnostico || p.dias_reposo) lineas.push(`  Traía: ${[p.diagnostico, p.dias_reposo ? p.dias_reposo + ' días de reposo' : '', p.medico_tratante ? 'tratante ' + p.medico_tratante : ''].filter(Boolean).join(', ')}.`);
      for (const d of h.dictamenes || []) {
        lineas.push(`  Dictamen ${d.numero} (${d.medico}): ` + [
          d.diagnostico && `diagnóstico ${d.diagnostico}`,
          d.aptitud ? `aptitud: ${d.aptitud}${d.aptitud_detalle ? ` (${d.aptitud_detalle})` : ''}` : 'no dictamina aptitud',
          d.dias_reposo ? `${d.dias_reposo} días de reposo` : '',
          d.derivacion && `derivación a ${d.derivacion}`].filter(Boolean).join('; ') + '.');
        if (d.conclusion) lineas.push(`  Conclusión: ${d.conclusion}`);
        if (d.indicaciones) lineas.push(`  Indicaciones: ${d.indicaciones}`);
      }
    } else if (h.tipo === 'certificado' || h.tipo === 'informe') {
      const l = lectura(h.tipo, h.certificado_id || h.informe_id);
      const nombre = h.tipo === 'certificado' ? 'Certificado presentado' : 'Informe adjunto';
      if (!l) { lineas.push(`[${cuando}] ${nombre}: "${h.titulo}" (no se pudo leer su contenido).`); continue; }
      lineas.push(`[${cuando}] ${nombre} (${l.tipo_documento}, emitido ${l.fecha_emision || 'sin fecha'}${l.profesional ? ` por ${l.profesional}` : ''}${l.especialidad ? `, ${l.especialidad}` : ''}): ` +
        [l.diagnostico && `diagnóstico ${l.diagnostico}`,
         l.dias_reposo != null && `${l.dias_reposo} días de reposo${l.reposo_desde ? ` del ${l.reposo_desde}` : ''}${l.reposo_hasta ? ` al ${l.reposo_hasta}` : ''}`,
         l.indicaciones && `indicaciones: ${l.indicaciones}`].filter(Boolean).join('; ') + `. ${l.resumen}${l.legible ? '' : ' (lectura dudosa)'}`);
    } else if (h.tipo === 'caso') {
      lineas.push(`[${cuando}] ${h.titulo} de ${h.empresa}${h.detalle ? `: ${h.detalle}` : ''}${h.extra ? ` Documentación declarada: ${h.extra}` : ''}`);
    } else if (h.tipo === 'control') {
      lineas.push(`[${cuando}] ${h.titulo}. ${h.detalle || ''}`.trim());
    }
  }
  return lineas.join('\n');
}

const SISTEMA_RESUMEN = `Sos médico laboral y escribís el resumen de un legajo de seguimiento para que otro médico del equipo, antes de atender al paciente, entienda en un minuto en qué situación está. Usá solo los datos que te pasan: no agregues diagnósticos, fechas ni conclusiones que no estén. Escribí en español rioplatense profesional, en prosa (sin títulos, sin viñetas, sin markdown), en tres o cuatro párrafos cortos:
1. Situación actual: diagnóstico vigente, último dictamen (aptitud y reposo, si se dictaminaron) y qué está pendiente.
2. Evolución: cómo fue cambiando el cuadro a lo largo de las consultas, con fechas.
3. Documentación presentada: qué certificados e informes trajo, de quién y qué indican; señalá si coinciden o no con lo dictaminado y si hay períodos de reposo sin certificado o certificados que se superponen.
4. Si corresponde, lo que convendría evaluar en el próximo control (por ejemplo, si el caso va camino a junta médica). Omití este párrafo si no hay nada que decir.
Cuando un informe no dictamina aptitud, no la infieras.`;

app.post('/api/seguimientos/:id/resumen', authMiddleware, async (req, res) => {
  try {
    const seg = await seguimientoVisiblePara(req.params.id, req.usuario);
    if (!seg) return res.status(404).json({ error: 'Seguimiento no encontrado' });
    const legajo = await armarLegajo(seg);
    const firma = firmaDelLegajo(legajo);
    if (!req.body?.forzar && seg.resumen_ia && seg.resumen_ia_firma === firma) {
      return res.json({ ok: true, resumen_ia: { texto: seg.resumen_ia, generado_en: seg.resumen_ia_en, desactualizado: false } });
    }
    // El resumen tiene que conocer el contenido de los certificados: primero se lee lo que falte
    const { lecturas, errores } = await leerPendientes(legajo.hitos);
    if (!legajo.hitos.some(h => ['turno', 'inasistencia', 'certificado', 'informe', 'caso'].includes(h.tipo))) {
      return res.status(400).json({ error: 'El seguimiento todavía no tiene consultas ni documentos para resumir.' });
    }
    const texto = await preguntarAlModelo({
      system: SISTEMA_RESUMEN, effort: 'medium',
      content: [{ type: 'text', text: `Datos del legajo, en orden cronológico:\n\n${textoParaResumen(legajo, lecturas)}` }]
    });
    const r = await pool.query(
      `UPDATE seguimientos SET resumen_ia=$1, resumen_ia_en=NOW(), resumen_ia_firma=$2 WHERE id=$3 RETURNING resumen_ia_en`,
      [texto, firma, seg.id]);
    res.json({ ok: true, errores, resumen_ia: { texto, generado_en: r.rows[0].resumen_ia_en, desactualizado: false } });
  } catch (err) {
    console.error('IA resumen:', err.message);
    fallo(res, err);
  }
});

// --- Facturación: casos resueltos del mes, agrupados por empresa ---
app.get('/api/ausentismo/facturacion', adminMiddleware, async (req, res) => {
  const mes = req.query.mes || new Date().toISOString().slice(0, 7); // YYYY-MM
  if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ error: 'Mes inválido, se espera AAAA-MM' });
  try {
    const r = await pool.query(`
      SELECT c.id, c.empresa_nombre, c.trabajador_nombre, c.trabajador_dni, c.resuelto_en,
             m.nombre AS profesional_nombre,
             -- Se factura por caso, pero un caso puede cerrar con más de un informe. El
             -- conteo va a la vista para que al cerrar el mes se vea y se decida, en vez de
             -- facturar de menos sin que nadie lo note.
             (SELECT COUNT(*) FROM informes_ausentismo i WHERE i.caso_id = c.id)
             + (SELECT COUNT(*) FROM dictamenes d WHERE d.turno_id = c.turno_id) AS informes
      FROM casos_ausentismo c
      LEFT JOIN medicos m ON m.id = c.profesional_id
      WHERE c.estado = 'resuelto' AND to_char(c.resuelto_en,'YYYY-MM') = $1
      ORDER BY c.empresa_nombre, c.resuelto_en`, [mes]);

    const porEmpresa = {};
    for (const c of r.rows) {
      if (!porEmpresa[c.empresa_nombre]) porEmpresa[c.empresa_nombre] = { empresa: c.empresa_nombre, casos: [], cantidad: 0 };
      porEmpresa[c.empresa_nombre].casos.push(c);
      porEmpresa[c.empresa_nombre].cantidad++;
    }
    res.json({ ok: true, mes, total_casos: r.rows.length, empresas: Object.values(porEmpresa) });
  } catch (err) { fallo(res, err); }
});

// --- Portal de la empresa: abre casos y sigue los suyos ---
app.post('/api/empresa/ausentismo/casos', empresaAuthMiddleware, async(req,res)=>{
  const {trabajador_nombre,trabajador_dni,trabajador_telefono,motivo,documentacion,domicilio,trabajador_email}=req.body;
  const solicitante_email=req.body.solicitante_email || req.empresa.email;
  if(!trabajador_nombre?.trim()||!motivo?.trim())return res.status(400).json({error:'Completá trabajador y motivo de la ausencia'});
  try{requireEmails({solicitante_email,trabajador_email});}catch(e){return res.status(400).json({error:e.message});}
  const db=await pool.connect();let id,mailId,created,g;
  try{
    g=domicilio?await geocodificar(domicilio):{punto:null};
    await db.query('BEGIN');
    const result=await db.query(`INSERT INTO casos_ausentismo
      (empresa_id,empresa_nombre,trabajador_nombre,trabajador_dni,trabajador_telefono,motivo,documentacion,domicilio,domicilio_lat,domicilio_lng,solicitante_email,trabajador_email)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id,creado_en`,
      [req.empresa.id,req.empresa.nombre,trabajador_nombre.trim(),trabajador_dni||'',trabajador_telefono||'',motivo.trim(),documentacion||'',
      (domicilio||'').trim(),g.punto?.lat??null,g.punto?.lng??null,solicitante_email.trim(),trabajador_email.trim()]);
    id=result.rows[0].id;created=result.rows[0].creado_en;
    mailId=await caseNotifications.request(db,{id,empresa_nombre:req.empresa.nombre,trabajador_nombre,solicitante_email,trabajador_email});
    await db.query('COMMIT');
  }catch(e){await db.query('ROLLBACK');return res.status(500).json({error:'No se pudo registrar la solicitud'});}finally{db.release();}
  await vincularASeguimientosAbiertos({casoId:id,nombre:trabajador_nombre,dni:trabajador_dni});
  const correo=await caseNotifications.deliver(mailId);
  res.json({ok:true,id,creado_en:created,correo_solicitud:correo,domicilio_ubicado:!!g.punto,domicilio_normalizado:g.punto?.normalizada||null});
});

app.get('/api/empresa/ausentismo/casos', empresaAuthMiddleware, async (req, res) => {
  try {
    // La empresa ve el estado y el profesional, pero no las notas internas de MEDGRUP
    const r = await pool.query(`
      SELECT c.id, c.trabajador_nombre, c.trabajador_dni, c.trabajador_telefono, c.motivo,
             c.documentacion,c.solicitante_email,c.trabajador_email, c.estado, c.creado_en, c.resuelto_en, c.turno_id, c.tipo_control,
             c.domicilio, (c.domicilio_lat IS NOT NULL) AS domicilio_ubicado,
             m.nombre AS profesional_nombre, m.especialidad AS profesional_especialidad,
             t.fecha AS turno_fecha, t.hora AS turno_hora,
             (SELECT d.id FROM dictamenes d WHERE d.turno_id = c.turno_id ORDER BY d.creado_en DESC LIMIT 1) AS dictamen_id,
             (SELECT COUNT(*) FROM informes_ausentismo i WHERE i.caso_id = c.id) AS informes_adjuntos,
             c.caso_anterior_id, (c.estado = 'resuelto' AND c.turno_id IS NOT NULL AND NOT EXISTS
              (SELECT 1 FROM eventos_turno et WHERE et.turno_id = c.turno_id AND et.tipo = 'union_paciente')) AS no_comparecio
      FROM casos_ausentismo c
      LEFT JOIN medicos m ON m.id = c.profesional_id
      LEFT JOIN turnos  t ON t.id = c.turno_id
      WHERE c.empresa_nombre = $1
      ORDER BY c.creado_en DESC`, [req.empresa.nombre]);
    res.json({ ok: true, casos: r.rows });
  } catch (err) { fallo(res, err); }
});

app.post('/api/empresa/ausentismo/casos/:id/cancelar', empresaAuthMiddleware, async (req, res) => {
  try {
    const r = await pool.query('SELECT estado FROM casos_ausentismo WHERE id=$1 AND empresa_nombre=$2',
      [req.params.id, req.empresa.nombre]);
    if (!r.rows.length) return res.status(404).json({ error: 'Caso no encontrado' });
    if (r.rows[0].estado === 'resuelto') return res.status(400).json({ error: 'El caso ya fue resuelto' });
    if (r.rows[0].estado === 'cancelado') return res.json({ ok: true, estado: 'cancelado' });
    await pool.query(`UPDATE casos_ausentismo SET estado='cancelado' WHERE id=$1`, [req.params.id]);
    res.json({ ok: true, estado: 'cancelado' });
  } catch (err) { fallo(res, err); }
});

const importador = require('./lib/importador').createImportador({ app, pool, adminMiddleware, fallo, vincular: vincularASeguimientosAbiertos });
// Enlaces cortos: lo que se comparte por WhatsApp o correo es /i/código, no la dirección larga.
const shortLinks = require('./lib/short-links').createShortLinks({
  pool, secret: process.env.PARTICIPANT_ACCESS_SECRET || process.env.SESSION_SECRET, baseUrl: baseUrlApp, allowedHosts: ['daily.co'] });
shortLinks.mount(app, path.join(__dirname, 'public', 'enlace-vencido.html'));
app.post('/api/enlaces/acortar', authMiddleware, async (req, res) => {
  const url = req.body?.url;
  if (!shortLinks.destinoPermitido(url)) return res.status(400).json({ error: 'Ese enlace no se puede acortar.' });
  res.json({ ok: true, link: await shortLinks.shorten(url) });
});
const participantAccess = require('./lib/participant-access').createParticipantAccess({
  app,pool,authMiddleware,shorten:u=>shortLinks.shorten(u),secret:process.env.PARTICIPANT_ACCESS_SECRET||process.env.SESSION_SECRET,patient:(req,db)=>turnoChat.authorizePatient(req,db),hashDictamen
});
const turnoChat = require('./lib/turno-chat').createTurnoChat({
  app, pool, authMiddleware, shorten: u => shortLinks.shorten(u), enabled: process.env.ENABLE_TURNO_CHAT !== 'false', stableSecret: process.env.PARTICIPANT_ACCESS_SECRET||process.env.SESSION_SECRET, externalDoctor:participantAccess.authorize
});

app.get('/empresa', (req, res) => res.sendFile(path.join(__dirname, 'public', 'empresa.html')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

initDB().then(async () => {
  await caseNotifications.init();
  await doctorReminders.init();
  await sessionStore.init();
  await auditoria.init();
  await importador.init();
  await shortLinks.init().catch(err => console.error('Enlaces cortos no disponibles; se usan los enlaces completos:', err.message));
  await participantAccess.init();
  try { await turnoChat.init(); }
  catch (err) { console.error('Chat no disponible; se conserva el ingreso habitual:', err.message); }
  app.listen(PORT, () => console.log(`MEDGRUP en puerto ${PORT}`));
  registrarWebhookDaily();
  const emailTimer=setInterval(()=>caseNotifications.processPending().catch(()=>console.error('email_queue_retry_failed')),60000);
  emailTimer.unref();
  const reminderTimer=setInterval(()=>doctorReminders.processPending().catch(()=>console.error('doctor_reminder_failed')),60000);
  reminderTimer.unref();
  doctorReminders.processPending().catch(()=>console.error('doctor_reminder_failed'));
});

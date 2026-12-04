const { google } = require('googleapis');
const { jwtClient, ensureGoogleJwtAuth } = require('../config/google');
const sourceCatalog = require('../config/mobilitySources.json');

const CACHE_TTL_MS = 5 * 60 * 1000;
let cachedReport = null;

const normalizeText = (value) => String(value ?? '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[\r\n]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .toLowerCase();

const cleanText = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

const isConfiguredSource = (source) => (
  source && source.spreadsheetId && !source.spreadsheetId.startsWith('PEGAR_')
);

const quoteSheetName = (name) => `'${String(name).replace(/'/g, "''")}'`;

const getSheetsClient = async () => {
  await ensureGoogleJwtAuth();
  return google.sheets({ version: 'v4', auth: jwtClient });
};

const buildHeaderMap = (headers = []) => {
  const map = new Map();
  headers.forEach((header, index) => {
    const key = normalizeText(header);
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(index);
  });
  return map;
};

const buildStudentHeaderRow = (values = []) => {
  const firstHeaderRow = values[0] || [];
  const secondHeaderRow = values[1] || [];
  const length = Math.max(firstHeaderRow.length, secondHeaderRow.length);
  return Array.from({ length }, (_, index) => (
    cleanText(secondHeaderRow[index]) || cleanText(firstHeaderRow[index])
  ));
};

const findHeaderIndex = (headerMap, aliases = [], occurrence = 0) => {
  for (const alias of aliases) {
    const indexes = headerMap.get(normalizeText(alias)) || [];
    if (indexes[occurrence] !== undefined) return indexes[occurrence];
  }
  return -1;
};

const getCell = (row, headerMap, aliases, occurrence = 0) => {
  const index = findHeaderIndex(headerMap, aliases, occurrence);
  return index >= 0 ? row[index] ?? '' : '';
};

const getCellByHeaderMatch = (row, headerMap, matcher) => {
  for (const [header, indexes] of headerMap.entries()) {
    if (matcher(header) && indexes[0] !== undefined) return row[indexes[0]] ?? '';
  }
  return '';
};

const isCivilStatusHeader = (header) => (
  header.includes('estado civil') ||
  header.includes('estado_civil') ||
  header.includes('id estado civil') ||
  header.includes('id_estado_civil') ||
  header.endsWith('civil')
);

const getStatusValue = (row, headerMap) => cleanText(
  getCell(row, headerMap, [
    'estado de la solicitud',
    'estado solicitud',
    'estado',
    'situacion de la solicitud',
    'situacion',
    'status',
  ]) ||
  getCellByHeaderMatch(row, headerMap, (header) => (
    !isCivilStatusHeader(header) && (
      header.includes('estado') || header.includes('situacion') || header.includes('status')
    )
  )),
);

const getCellNear = (row, headerMap, aliases, startIndex, maxDistance = 5) => {
  const indexes = [];
  aliases.forEach((alias) => {
    (headerMap.get(normalizeText(alias)) || []).forEach((index) => indexes.push(index));
  });
  const index = indexes
    .filter((candidate) => candidate >= startIndex && candidate <= startIndex + maxDistance)
    .sort((a, b) => a - b)[0];
  return index === undefined ? '' : row[index] ?? '';
};

const parseCountry = (value) => {
  const raw = cleanText(value);
  const locationParts = raw.split(/\s*,\s*|\s+[-–—]\s+/).filter(Boolean);
  const countryValue = cleanText(locationParts.at(-1) || raw);
  const match = countryValue.match(/^(\d{3})\s+(.+)$/);
  return {
    code: match ? match[1] : '',
    name: cleanText(match ? match[2] : countryValue),
  };
};

const parseYear = (value, sourceYear) => {
  const match = String(value ?? '').match(/\b(19|20)\d{2}\b/);
  return match ? Number(match[0]) : sourceYear;
};

const hasFinancing = (value) => {
  const normalized = normalizeText(value);
  if (!normalized) return null;
  if (['no aplica', 'sin financiamiento', 'no', '0'].includes(normalized)) return false;
  return true;
};

const directoryRowsToMap = (rows = []) => {
  const map = new Map();
  let currentSchool = '';
  let currentLevel = '';

  rows.slice(3).forEach((row) => {
    const codePlan = cleanText(row[0]);
    const program = cleanText(row[1]);
    const snies = cleanText(row[2]);
    if (!program) return;

    const normalizedProgram = normalizeText(program);
    const looksLikeSchool = !codePlan && !snies && (
      normalizedProgram.startsWith('escuela de ') ||
      normalizedProgram.startsWith('facultad de ')
    );
    const looksLikeLevel = !codePlan && !snies && (
      normalizedProgram === 'pregrado' ||
      normalizedProgram === 'posgrado' ||
      normalizedProgram.includes('programas academicos')
    );

    if (looksLikeSchool) {
      currentSchool = program;
      currentLevel = '';
      return;
    }
    if (looksLikeLevel) {
      currentLevel = program;
      return;
    }

    const entry = {
      school: currentSchool,
      level: currentLevel,
      program,
      planCode: codePlan,
      snies,
    };
    if (codePlan) map.set(`plan:${normalizeText(codePlan)}`, entry);
    if (snies) map.set(`snies:${normalizeText(snies)}`, entry);
    map.set(`program:${normalizedProgram}`, entry);
  });

  return map;
};

const enrichWithDirectory = (record, directoryMap) => {
  if (!directoryMap) return record;
  const byPlan = record.programCode ? directoryMap.get(`plan:${normalizeText(record.programCode)}`) : null;
  const bySnies = record.snies ? directoryMap.get(`snies:${normalizeText(record.snies)}`) : null;
  const byProgram = record.homeProgram ? directoryMap.get(`program:${normalizeText(record.homeProgram)}`) : null;
  const match = byPlan || bySnies || byProgram;
  return match ? { ...record, school: record.school || match.school, directoryLevel: match.level } : record;
};

const parseStudentRow = ({ row, headerMap, source, category, directoryMap }) => {
  const id = cleanText(getCell(row, headerMap, ['no.', 'n°', 'nº', 'n']));
  const name = cleanText(getCell(row, headerMap, ['nombre'])) + ' ' + cleanText(getCell(row, headerMap, ['apellido', 'apellidos']));
  const homeProgramIndex = findHeaderIndex(headerMap, ['programa academico de origen']);
  const destinationProgramIndex = findHeaderIndex(headerMap, ['programa academico de destino (1)', 'programa academico que le recibe (1)']);
  const homeProgram = cleanText(homeProgramIndex >= 0 ? row[homeProgramIndex] : getCell(row, headerMap, ['detalle']));
  const program = cleanText(destinationProgramIndex >= 0 ? row[destinationProgramIndex] : '');
  const programCodeStart = source.direction === 'entrante'
    ? (destinationProgramIndex >= 0 ? destinationProgramIndex : 0)
    : (homeProgramIndex >= 0 ? homeProgramIndex : 0);
  const programCode = getCellNear(row, headerMap, ['codigo del programa'], programCodeStart);
  const origin = parseCountry(getCell(row, headerMap, ['pais de origen']));
  const destination = parseCountry(getCell(row, headerMap, ['pais de destino']));
  const startDate = cleanText(getCell(row, headerMap, ['fecha inicio', 'fecha']));
  const sourceYear = Number(source.year);
  const status = getStatusValue(row, headerMap);
  const record = {
    id: `${source.year}-${source.direction}-${category}-${id || Math.random().toString(36).slice(2)}`,
    sourceYear,
    direction: source.direction,
    category,
    year: sourceYear,
    startDate,
    startYear: parseYear(startDate, sourceYear),
    endYear: parseYear(getCell(row, headerMap, ['ano final', 'año final']), sourceYear),
    name: name.trim(),
    originCountry: origin.name,
    originCountryCode: origin.code,
    destinationCountry: destination.name,
    destinationCountryCode: destination.code,
    originInstitution: cleanText(getCell(row, headerMap, ['universidad de procedencia'])),
    destinationInstitution: cleanText(getCell(row, headerMap, ['universidad - institucion receptora', 'universidad receptora'])),
    cityDestination: cleanText(getCell(row, headerMap, ['ciudad sede', 'ciudad-sede', 'ciudad - sede'])),
    homeProgram,
    program,
    programCode: cleanText(programCode),
    school: cleanText(getCell(row, headerMap, ['facultad del programa academico', 'escuela'])),
    activity: cleanText(getCell(row, headerMap, ['actividad a desarrollar', 'rotacion'])),
    financing: hasFinancing(getCell(row, headerMap, ['financiamiento'])),
    status,
  };
  return enrichWithDirectory(record, directoryMap);
};

const parseProfessorRow = ({ row, headerMap, source, directoryMap }) => {
  const isIncoming = source.direction === 'entrante';
  const genericCountry = getCell(row, headerMap, ['pais']);
  const origin = parseCountry(
    getCell(row, headerMap, ['pais de la inst. de origen', 'pais de origen']) ||
    (isIncoming ? genericCountry : ''),
  );
  const destination = parseCountry(
    getCell(row, headerMap, ['pais de destino']) ||
    (!isIncoming ? genericCountry : ''),
  );
  const startDate = cleanText(getCell(row, headerMap, ['fecha inicio']));
  const program = cleanText(getCell(row, headerMap, ['programa academico que le recibe (1)', 'programa academico']));
  const school = cleanText(getCell(row, headerMap, [
    isIncoming ? 'escuela que le recibe / dependencia' : 'escuela',
  ]));
  const status = getStatusValue(row, headerMap);
  const record = {
    id: `${source.year}-${source.direction}-profesores-${cleanText(getCell(row, headerMap, ['#', 'no.'])) || Math.random().toString(36).slice(2)}`,
    sourceYear: Number(source.year),
    direction: source.direction,
    category: 'profesores',
    year: Number(source.year),
    startDate,
    startYear: parseYear(startDate, source.year),
    endYear: parseYear(getCell(row, headerMap, ['fecha final', 'fecha finalizacion']), source.year),
    name: cleanText(getCell(row, headerMap, ['nombre'])),
    originCountry: origin.name,
    originCountryCode: origin.code,
    destinationCountry: destination.name,
    destinationCountryCode: destination.code,
    originInstitution: cleanText(getCell(row, headerMap, ['universidad de procedencia'])),
    destinationInstitution: '',
    cityDestination: cleanText(getCell(row, headerMap, ['ciudad de destino'])),
    homeProgram: '',
    program,
    programCode: '',
    school,
    department: cleanText(getCell(row, headerMap, ['departamento'])),
    activity: cleanText(getCell(row, headerMap, ['actividad', 'actividad a desarrollar'])),
    financing: null,
    days: cleanText(getCell(row, headerMap, ['no. de dias'])),
    status,
  };
  return enrichWithDirectory(record, directoryMap);
};

const parseTab = ({ values, source, category, directoryMap }) => {
  if (!Array.isArray(values) || values.length < 2) return [];
  const headerRowIndex = source.direction === 'entrante' && category !== 'profesores' ? 1 : 0;
  const headerRow = source.direction === 'entrante' && category !== 'profesores'
    ? buildStudentHeaderRow(values)
    : values[headerRowIndex] || [];
  const headerMap = buildHeaderMap(headerRow);
  return values.slice(headerRowIndex + 1)
    .filter((row) => {
      if (!cleanText(row[0])) return false;
      const basicFields = [
        getCell(row, headerMap, ['nombre']),
        getCell(row, headerMap, ['apellido', 'apellidos']),
        getCell(row, headerMap, ['fecha inicio', 'fecha']),
        getCell(row, headerMap, ['correo electronico', 'correo']),
        getCell(row, headerMap, ['programa academico de origen', 'programa academico', 'detalle']),
        getCell(row, headerMap, ['universidad de procedencia', 'universidad - institucion receptora']),
        getCell(row, headerMap, ['pais de origen', 'pais de destino', 'pais de la inst. de origen']),
      ];
      return basicFields.some((value) => cleanText(value));
    })
    .map((row) => category === 'profesores'
      ? parseProfessorRow({ row, headerMap, source, directoryMap })
      : parseStudentRow({ row, headerMap, source, category, directoryMap }));
};

const loadSource = async (sheets, source, directoryRows) => {
  if (!isConfiguredSource(source)) return [];
  const categories = ['pregrado', 'posgrado', 'profesores'];
  const ranges = categories.map((category) => `${quoteSheetName(source.tabs[category])}!A:ZZ`);
  const response = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: source.spreadsheetId,
    ranges,
    valueRenderOption: 'FORMATTED_VALUE',
  });
  const directoryMap = directoryRows ? directoryRowsToMap(directoryRows) : null;
  return categories.flatMap((category, index) => parseTab({
    values: response.data.valueRanges?.[index]?.values || [],
    source,
    category,
    directoryMap,
  }));
};

const getMobilityReport = async (req, res) => {
  try {
    const configuredSources = (sourceCatalog.sources || []).filter(isConfiguredSource);
    const missingConfiguration = (sourceCatalog.sources || []).filter((source) => !isConfiguredSource(source)).map((source) => ({
      year: source.year,
      direction: source.direction,
    }));
    if (!configuredSources.length) {
      return res.status(503).json({
        status: false,
        message: 'No hay fuentes de movilidad configuradas. Agrega los IDs de los Sheets en mobilitySources.json.',
        data: { years: [], records: [], missingConfiguration },
      });
    }

    if (cachedReport && Date.now() - cachedReport.createdAt < CACHE_TTL_MS) {
      return res.json({ status: true, data: { ...cachedReport.data, missingConfiguration, cached: true } });
    }

    const sheets = await getSheetsClient();
    const directorySource = configuredSources.find((source) => source.tabs?.directorio);
    let directoryRows = null;
    if (directorySource) {
      const directoryResponse = await sheets.spreadsheets.values.get({
        spreadsheetId: directorySource.spreadsheetId,
        range: `${quoteSheetName(directorySource.tabs.directorio)}!A:Z`,
        valueRenderOption: 'FORMATTED_VALUE',
      });
      directoryRows = directoryResponse.data.values || [];
    }
    const sourceRecords = await Promise.all(configuredSources.map((source) => loadSource(sheets, source, directoryRows)));
    const records = sourceRecords.flat();
    const years = [...new Set(records.map((record) => record.sourceYear))].sort((a, b) => a - b);
    const data = { years, records, generatedAt: new Date().toISOString() };
    cachedReport = { createdAt: Date.now(), data };
    return res.json({ status: true, data: { ...data, missingConfiguration, cached: false } });
  } catch (error) {
    console.error('Error obteniendo informe de movilidad:', error);
    return res.status(500).json({ status: false, message: error.message });
  }
};

module.exports = { getMobilityReport };

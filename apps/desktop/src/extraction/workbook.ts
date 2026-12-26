import {
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
  type FileEntry,
} from '@zip.js/zip.js';
import type { RuntimeArgs } from '@aria/shared';
import { officeBytes, officeEntries, officeXml } from './office-archive';

type Inspection = Omit<RuntimeArgs<'files.inspect_workbook'>, 'fileId'>;
type Change = RuntimeArgs<'files.edit_workbook'>['changes'][number];
const xmlNS = 'http://www.w3.org/XML/1998/namespace';
const maxRow = 1_048_576;
const maxColumn = 16_384;

function parseXml(xml: string) {
  if (/<!DOCTYPE/i.test(xml)) throw new Error('Office document types are unsupported.');
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  if (document.querySelector('parsererror')) throw new Error('A workbook XML part is invalid.');
  return document.documentElement;
}

function children(element: Element, name: string) {
  return Array.from(element.children).filter(
    (child) => child.namespaceURI === element.namespaceURI && child.localName === name,
  );
}

function appendElement(parent: Element, name: string, before: Node | null = null) {
  const element = parent.ownerDocument.createElementNS(parent.namespaceURI, name);
  parent.insertBefore(element, before);
  return element;
}

function coordinates(cell: string) {
  const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(cell);
  if (!match) throw new Error('Use a valid Excel cell address.');
  const row = Number(match[2]);
  const column = [...match[1]].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0);
  if (row > maxRow || column > maxColumn) throw new Error('The cell is outside the Excel grid.');
  return { row, column };
}

function address(row: number, column: number) {
  let letters = '';
  for (let index = column; index > 0; index = Math.floor((index - 1) / 26))
    letters = String.fromCharCode(65 + ((index - 1) % 26)) + letters;
  return letters + row;
}

function rectangle(ref: string) {
  const [first, last = first] = ref.split(':').map(coordinates);
  return { first, last };
}

async function withWorkbook<T>(
  base64: string,
  visit: (
    entries: Awaited<ReturnType<typeof officeEntries>>,
    workbook: Element,
    sheets: Map<string, FileEntry>,
  ) => Promise<T>,
) {
  const zip = new ZipReader(
    new Uint8ArrayReader(Uint8Array.from(atob(base64), (value) => value.charCodeAt(0))),
  );
  try {
    const entries = await officeEntries(zip);
    if (
      entries.some(
        ({ filename }) =>
          filename.startsWith('/') || filename.includes('\\') || filename.split('/').includes('..'),
      )
    )
      throw new Error('The workbook contains an invalid archive path.');
    const files = new Map(
      entries.filter((entry) => !entry.directory).map((entry) => [entry.filename, entry]),
    );
    const part = files.get('xl/workbook.xml');
    const relationships = files.get('xl/_rels/workbook.xml.rels');
    if (!part || !relationships) throw new Error('The attachment lacks a readable Excel workbook.');
    const workbook = parseXml(await officeXml(part));
    const links = parseXml(await officeXml(relationships));
    const targets = new Map<string, FileEntry>();
    for (const link of children(links, 'Relationship')) {
      if (
        !link.getAttribute('Type')?.endsWith('/worksheet') ||
        link.getAttribute('TargetMode') === 'External'
      )
        continue;
      const root = 'https://workbook.invalid';
      const target = new URL(link.getAttribute('Target') ?? '', root + '/xl/workbook.xml');
      const file =
        target.origin === root && !target.search && !target.hash
          ? files.get(decodeURIComponent(target.pathname.slice(1)))
          : undefined;
      const linkId = link.getAttribute('Id');
      if (!file || !linkId || targets.has(linkId))
        throw new Error('The workbook has an invalid worksheet reference.');
      targets.set(linkId, file);
    }
    const sheets = new Map<string, FileEntry>();
    const table = children(workbook, 'sheets')[0];
    if (!table) throw new Error('The workbook has no worksheet list.');
    for (const sheet of children(table, 'sheet')) {
      const name = sheet.getAttribute('name');
      const relationship = Array.from(sheet.attributes).find(
        (attribute) =>
          attribute.localName === 'id' && attribute.namespaceURI?.endsWith('/relationships'),
      );
      const file = relationship && targets.get(relationship.value);
      if (!file) continue;
      if (!name || sheets.has(name)) throw new Error('The workbook has an invalid worksheet name.');
      sheets.set(name, file);
    }
    if (!sheets.size) throw new Error('The workbook has no editable worksheets.');
    return await visit(entries, workbook, sheets);
  } finally {
    await zip.close();
  }
}

function xmlText(node: Element | undefined): string {
  if (!node) return '';
  return Array.from(node.getElementsByTagNameNS(node.namespaceURI, 't'))
    .filter((element) => element.parentElement?.localName !== 'rPh')
    .map((element) => element.textContent ?? '')
    .join('')
    .replace(/_x([0-9a-f]{4})_/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function excelText(value: string) {
  const escaped = value.replace(/_x[0-9a-f]{4}_/gi, (match) => '_x005F_' + match.slice(1));
  return Array.from(escaped, (character) => {
    const code = character.charCodeAt(0);
    const invalid =
      (code < 32 && code !== 9 && code !== 10) ||
      code >= 0xfffe ||
      (character.length === 1 && code >= 0xd800 && code <= 0xdfff);
    return invalid ? '_x' + code.toString(16).padStart(4, '0') + '_' : character;
  }).join('');
}

export async function inspectWorkbook(base64: string, input: Inspection) {
  try {
    return {
      data: await withWorkbook(base64, async (entries, _workbook, sheets) => {
        if (!input.sheet) return { sheets: [...sheets.keys()].slice(0, 200) };
        const part = sheets.get(input.sheet);
        if (!part) throw new Error('The named worksheet does not exist.');
        const shared = entries.find((entry) => entry.filename === 'xl/sharedStrings.xml');
        const strings =
          shared && !shared.directory ? children(parseXml(await officeXml(shared)), 'si') : [];
        const document = parseXml(await officeXml(part));
        const data = children(document, 'sheetData')[0];
        if (!data) throw new Error('The worksheet has no cell data.');
        const requested = input.cell ? coordinates(input.cell) : undefined;
        const startRow = requested?.row ?? input.startRow ?? 1;
        const startColumn = requested?.column ?? input.startColumn ?? 1;
        const endRow = requested?.row ?? startRow + 11;
        const endColumn = requested?.column ?? startColumn + 9;
        const valueLimit = requested ? 2000 : 45;
        const cells = [];
        let nextRow: number | undefined;
        let nextColumn: number | undefined;
        for (const row of children(data, 'row')) {
          for (const cell of children(row, 'c')) {
            const ref = cell.getAttribute('r');
            if (!ref || (requested && ref !== input.cell)) continue;
            const { row, column } = coordinates(ref);
            if (row < startRow || column < startColumn) continue;
            if (row > endRow) {
              nextRow = Math.min(nextRow ?? row, row);
              continue;
            }
            if (column > endColumn) {
              nextColumn = Math.min(nextColumn ?? column, column);
              continue;
            }
            const type = cell.getAttribute('t');
            const raw = children(cell, 'v')[0]?.textContent ?? '';
            const text =
              type === 's'
                ? xmlText(strings[Number(raw)])
                : type === 'inlineStr'
                  ? xmlText(children(cell, 'is')[0])
                  : raw;
            const formula = children(cell, 'f')[0]?.textContent;
            cells.push({
              cell: ref,
              value: text.slice(0, valueLimit),
              ...(text.length > valueLimit && { truncated: true }),
              ...(formula !== undefined && { formula: true }),
            });
          }
        }
        return { sheet: input.sheet, cells, nextRow, nextColumn };
      }),
    };
  } catch (error) {
    return failure(error);
  }
}

function patchSheet(sheet: Element, changes: Change[]) {
  if (children(sheet, 'sheetProtection').length) throw new Error('The worksheet is protected.');
  const data = children(sheet, 'sheetData')[0];
  if (!data) throw new Error('The worksheet has no cell data.');
  const merges = children(sheet, 'mergeCells').flatMap((node) => children(node, 'mergeCell'));
  const arrays = Array.from(data.getElementsByTagNameNS(sheet.namespaceURI, 'f')).filter((node) =>
    ['array', 'dataTable'].includes(node.getAttribute('t') ?? ''),
  );
  const reserved = [...merges, ...arrays].flatMap((node) => {
    const ref = node.getAttribute('ref');
    return ref ? [{ ...rectangle(ref), merge: node.localName === 'mergeCell' }] : [];
  });
  const dimension = children(sheet, 'dimension')[0];
  const ref = dimension?.getAttribute('ref');
  const bounds = ref ? rectangle(ref) : undefined;
  const rows = children(data, 'row');
  const rowAt = new Map(rows.map((row) => [Number(row.getAttribute('r')), row]));
  const updatedRows = new Set<Element>();
  for (const { cell: ref, value } of changes) {
    const { row, column } = coordinates(ref);
    if (
      reserved.some(
        ({ first, last, merge }) =>
          row >= first.row &&
          row <= last.row &&
          column >= first.column &&
          column <= last.column &&
          !(merge && row === first.row && column === first.column),
      )
    )
      throw new Error('Choose a merged cell anchor or a cell outside a calculated range.');
    let rowElement = rowAt.get(row);
    if (!rowElement) {
      rowElement = appendElement(
        data,
        'row',
        rows.find((node) => Number(node.getAttribute('r')) > row),
      );
      rowElement.setAttribute('r', String(row));
      rowAt.set(row, rowElement);
    }
    const cells = children(rowElement, 'c');
    let cell = cells.find((node) => node.getAttribute('r') === ref);
    if (!cell) {
      cell = appendElement(
        rowElement,
        'c',
        cells.find((node) => coordinates(node.getAttribute('r') ?? '').column > column),
      );
      cell.setAttribute('r', ref);
    }
    if (children(cell, 'f').length || cell.hasAttribute('cm'))
      throw new Error('The selected cell contains a formula or calculated value.');
    for (const node of [...children(cell, 'v'), ...children(cell, 'is')]) node.remove();
    cell.removeAttribute('t');
    const next = children(cell, 'extLst')[0];
    if (typeof value === 'string') {
      cell.setAttribute('t', 'inlineStr');
      const text = appendElement(appendElement(cell, 'is', next), 't');
      text.setAttributeNS(xmlNS, 'xml:space', 'preserve');
      text.textContent = excelText(value);
    } else if (value !== null) {
      if (typeof value === 'boolean') cell.setAttribute('t', 'b');
      appendElement(cell, 'v', next).textContent =
        typeof value === 'boolean' ? String(Number(value)) : String(value);
    }
    updatedRows.add(rowElement);
    if (bounds) {
      bounds.first.row = Math.min(bounds.first.row, row);
      bounds.first.column = Math.min(bounds.first.column, column);
      bounds.last.row = Math.max(bounds.last.row, row);
      bounds.last.column = Math.max(bounds.last.column, column);
    }
  }
  for (const row of updatedRows) row.removeAttribute('spans');
  if (dimension && bounds)
    dimension.setAttribute(
      'ref',
      address(bounds.first.row, bounds.first.column) +
        ':' +
        address(bounds.last.row, bounds.last.column),
    );
}

export async function editWorkbook(base64: string, changes: Change[]) {
  try {
    return {
      workbook: await withWorkbook(base64, async (entries, workbook, sheets) => {
        if (entries.some((entry) => entry.filename.startsWith('_xmlsignatures/')))
          throw new Error('Digitally signed workbooks require editing in Excel.');
        const groups = new Map<string, Change[]>();
        const seen = new Set<string>();
        for (const change of changes) {
          const key = JSON.stringify([change.sheet, change.cell]);
          if (seen.has(key)) throw new Error('An edit can target each cell only once.');
          seen.add(key);
          const group = groups.get(change.sheet) ?? [];
          group.push(change);
          groups.set(change.sheet, group);
        }
        const updated = new Map<string, string>();
        const serializer = new XMLSerializer();
        for (const [name, edits] of groups) {
          const part = sheets.get(name);
          if (!part || updated.has(part.filename))
            throw new Error('Choose a distinct, named worksheet.');
          const sheet = parseXml(await officeXml(part));
          edits.sort((first, second) => coordinates(first.cell).row - coordinates(second.cell).row);
          patchSheet(sheet, edits);
          updated.set(part.filename, serializer.serializeToString(sheet));
        }
        const afterCalculation = new Set([
          'oleSize',
          'customWorkbookViews',
          'pivotCaches',
          'smartTagPr',
          'smartTagTypes',
          'webPublishing',
          'fileRecoveryPr',
          'webPublishObjects',
          'extLst',
        ]);
        const calculation =
          children(workbook, 'calcPr')[0] ??
          appendElement(
            workbook,
            'calcPr',
            Array.from(workbook.children).find((element) =>
              afterCalculation.has(element.localName),
            ),
          );
        calculation.setAttribute('fullCalcOnLoad', '1');
        updated.set('xl/workbook.xml', serializer.serializeToString(workbook));
        const zip = new ZipWriter(new Uint8ArrayWriter());
        for (const entry of entries) {
          const xml = updated.get(entry.filename);
          await zip.add(
            entry.filename,
            entry.directory
              ? undefined
              : xml !== undefined
                ? new TextReader(xml)
                : new Uint8ArrayReader(await officeBytes(entry)),
            {
              directory: entry.directory,
            },
          );
        }
        const data = await zip.close();
        const chunks = [];
        for (let offset = 0; offset < data.length; offset += 24_576)
          chunks.push(btoa(String.fromCharCode(...data.subarray(offset, offset + 24_576))));
        return chunks.join('');
      }),
    };
  } catch (error) {
    return failure(error);
  }
}

function failure(error: unknown) {
  return {
    error: error instanceof Error ? error.message.slice(0, 300) : 'Workbook processing failed.',
  };
}

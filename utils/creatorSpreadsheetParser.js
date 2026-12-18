import AdmZip from 'adm-zip';

function decodeXmlEntities(str = '') {
    return String(str)
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function stripXmlTags(xml = '') {
    return decodeXmlEntities(String(xml).replace(/<[^>]+>/g, '')).trim();
}

function colLettersToIndex(letters = '') {
    let idx = 0;
    const upper = letters.toUpperCase();
    for (let i = 0; i < upper.length; i++) {
        idx = idx * 26 + (upper.charCodeAt(i) - 64);
    }
    return idx - 1;
}

/**
 * Parse RFC-4180 CSV text into a 2D array of strings.
 */
export function parseCsvRows(csvText = '') {
    const clean = String(csvText).replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < clean.length; i++) {
        const ch = clean[i];
        const next = clean[i + 1];

        if (inQuotes) {
            if (ch === '"' && next === '"') {
                field += '"';
                i++;
            } else if (ch === '"') {
                inQuotes = false;
            } else {
                field += ch;
            }
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ',') {
            row.push(field.trim());
            field = '';
        } else if (ch === '\r' && next === '\n') {
            row.push(field.trim());
            if (row.some((cell) => cell !== '')) rows.push(row);
            row = [];
            field = '';
            i++;
        } else if (ch === '\n' || ch === '\r') {
            row.push(field.trim());
            if (row.some((cell) => cell !== '')) rows.push(row);
            row = [];
            field = '';
        } else {
            field += ch;
        }
    }

    if (field.length > 0 || row.length > 0) {
        row.push(field.trim());
        if (row.some((cell) => cell !== '')) rows.push(row);
    }

    return rows;
}

/**
 * Parse .xlsx OOXML buffer into a 2D array of strings using adm-zip (zero extra deps).
 */
export function parseXlsxRows(buffer) {
    const zip = new AdmZip(buffer);
    const sharedEntry = zip.getEntry('xl/sharedStrings.xml');
    const sharedStrings = [];

    if (sharedEntry) {
        const sstXml = sharedEntry.getData().toString('utf8');
        const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
        let siMatch;
        while ((siMatch = siRegex.exec(sstXml)) !== null) {
            const inner = siMatch[1];
            const tParts = [];
            const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
            let tMatch;
            while ((tMatch = tRegex.exec(inner)) !== null) {
                tParts.push(decodeXmlEntities(tMatch[1]));
            }
            sharedStrings.push(tParts.join('').trim());
        }
    }

    // Locate first worksheet (sheet1.xml or first xl/worksheets/sheet*.xml)
    let sheetEntry = zip.getEntry('xl/worksheets/sheet1.xml');
    if (!sheetEntry) {
        const all = zip.getEntries();
        sheetEntry = all.find((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.entryName));
    }
    if (!sheetEntry) {
        throw new Error('No worksheet found inside the uploaded Excel (.xlsx) file.');
    }

    const sheetXml = sheetEntry.getData().toString('utf8');
    const rows = [];
    const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rowMatch;

    while ((rowMatch = rowRegex.exec(sheetXml)) !== null) {
        const rowXml = rowMatch[1];
        const rowCells = [];
        const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
        let cellMatch;
        let fallbackCol = 0;

        while ((cellMatch = cellRegex.exec(rowXml)) !== null) {
            const attrs = cellMatch[1] || '';
            const body = cellMatch[2] || '';

            const refMatch = attrs.match(/\br=["']([A-Za-z]+)\d+["']/);
            const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : fallbackCol;
            fallbackCol = colIdx + 1;

            const typeMatch = attrs.match(/\bt=["']([^"']+)["']/);
            const cellType = typeMatch ? typeMatch[1] : '';

            let value = '';
            if (cellType === 'inlineStr') {
                const isMatch = body.match(/<is\b[^>]*>([\s\S]*?)<\/is>/);
                value = isMatch ? stripXmlTags(isMatch[1]) : stripXmlTags(body);
            } else {
                const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
                const rawVal = vMatch ? decodeXmlEntities(vMatch[1]).trim() : '';
                if (cellType === 's') {
                    const idx = parseInt(rawVal, 10);
                    value = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
                } else {
                    value = rawVal;
                }
            }

            while (rowCells.length <= colIdx) rowCells.push('');
            rowCells[colIdx] = value;
        }

        if (rowCells.some((c) => String(c).trim() !== '')) {
            rows.push(rowCells);
        }
    }

    return rows;
}

function normalizeHeader(h = '') {
    return String(h)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
}

function resolveCorrectIndex(rawAnswer, options) {
    const val = String(rawAnswer ?? '').trim();
    if (!val) return -1;

    const upper = val.toUpperCase();
    const letterIdx = ['A', 'B', 'C', 'D', 'E', 'F'].indexOf(upper);
    if (letterIdx >= 0 && letterIdx < options.length) return letterIdx;

    // Handle "Option A" / "OPT1" / "1" (1-based) / "0" (0-based)
    const optPrefixMatch = upper.match(/^(?:OPT|OPTION)\s*([A-F1-6])$/);
    if (optPrefixMatch) {
        const token = optPrefixMatch[1];
        const lIdx = ['A', 'B', 'C', 'D', 'E', 'F'].indexOf(token);
        if (lIdx >= 0 && lIdx < options.length) return lIdx;
        const num = parseInt(token, 10);
        if (num >= 1 && num <= options.length) return num - 1;
    }

    if (/^\d+$/.test(val)) {
        const num = parseInt(val, 10);
        if (num >= 1 && num <= options.length) return num - 1;
        if (num === 0 && options.length > 0) return 0;
    }

    // Match option text directly (case-insensitive)
    const textIdx = options.findIndex(
        (opt) => opt.trim().toLowerCase() === val.toLowerCase()
    );
    return textIdx;
}

function normalizeDifficulty(raw = '') {
    const lower = String(raw).trim().toLowerCase();
    if (lower === 'easy') return 'Easy';
    if (lower === 'hard') return 'Hard';
    return 'Medium';
}

/**
 * Convert uploaded .csv or .xlsx buffer into validated CreatorExam question objects.
 */
export function parseQuestionsFromSpreadsheet(buffer, originalName = '') {
    const lowerName = String(originalName).toLowerCase();
    let rows = [];

    if (lowerName.endsWith('.xlsx')) {
        rows = parseXlsxRows(buffer);
    } else if (lowerName.endsWith('.csv') || lowerName.endsWith('.txt')) {
        rows = parseCsvRows(buffer.toString('utf8'));
    } else {
        // Auto-detect ZIP header PK\x03\x04 for .xlsx
        if (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b) {
            rows = parseXlsxRows(buffer);
        } else {
            rows = parseCsvRows(buffer.toString('utf8'));
        }
    }

    if (rows.length < 2) {
        return {
            questions: [],
            errors: ['Spreadsheet must include a header row and at least one question row.'],
        };
    }

    const headers = rows[0].map(normalizeHeader);
    const findCol = (aliases) => headers.findIndex((h) => aliases.includes(h));

    const idxQ = findCol(['question', 'questiontext', 'q', 'title', 'prompt']);
    const idxA = findCol(['optiona', 'option1', 'opta', 'opt1', 'a']);
    const idxB = findCol(['optionb', 'option2', 'optb', 'opt2', 'b']);
    const idxC = findCol(['optionc', 'option3', 'optc', 'opt3', 'c']);
    const idxD = findCol(['optiond', 'option4', 'optd', 'opt4', 'd']);
    const idxE = findCol(['optione', 'option5', 'opte', 'opt5', 'e']);
    const idxAns = findCol(['correct', 'correctanswer', 'correctoption', 'correctindex', 'answer', 'ans', 'rightans']);
    const idxExp = findCol(['explanation', 'solution', 'hint', 'desc']);
    const idxSub = findCol(['subject', 'topic', 'section']);
    const idxDiff = findCol(['difficulty', 'level']);
    const idxMarks = findCol(['marks', 'positivemarks', 'score']);
    const idxNeg = findCol(['negativemarks', 'negative', 'penalty']);

    if (idxQ < 0 || idxA < 0 || idxB < 0 || idxAns < 0) {
        return {
            questions: [],
            errors: [
                'Required columns not found. Expected headers: question, optionA, optionB, optionC, optionD, correct (e.g. A/B/C/D).',
            ],
        };
    }

    const questions = [];
    const errors = [];

    for (let r = 1; r < rows.length; r++) {
        const cols = rows[r];
        const rowNum = r + 1;
        const questionText = String(cols[idxQ] || '').trim();
        if (!questionText) continue;

        const rawOpts = [
            idxA >= 0 ? cols[idxA] : '',
            idxB >= 0 ? cols[idxB] : '',
            idxC >= 0 ? cols[idxC] : '',
            idxD >= 0 ? cols[idxD] : '',
            idxE >= 0 ? cols[idxE] : '',
        ]
            .map((v) => String(v || '').trim())
            .filter(Boolean);

        if (rawOpts.length < 2) {
            errors.push(`Row ${rowNum}: At least 2 options are required.`);
            continue;
        }

        const correctIndex = resolveCorrectIndex(cols[idxAns], rawOpts);
        if (correctIndex < 0 || correctIndex >= rawOpts.length) {
            errors.push(
                `Row ${rowNum}: Invalid correct answer "${cols[idxAns] ?? ''}". Use A/B/C/D or 1-${rawOpts.length}.`
            );
            continue;
        }

        const qObj = {
            questionText,
            options: rawOpts,
            correctIndex,
            explanation: idxExp >= 0 ? String(cols[idxExp] || '').trim() : '',
            subject: idxSub >= 0 && cols[idxSub] ? String(cols[idxSub]).trim() : 'General',
            difficulty: idxDiff >= 0 ? normalizeDifficulty(cols[idxDiff]) : 'Medium',
        };

        if (idxMarks >= 0 && cols[idxMarks] !== '' && !Number.isNaN(Number(cols[idxMarks]))) {
            qObj.marks = Math.max(0, Number(cols[idxMarks]));
        }
        if (idxNeg >= 0 && cols[idxNeg] !== '' && !Number.isNaN(Number(cols[idxNeg]))) {
            qObj.negativeMarks = Math.max(0, Number(cols[idxNeg]));
        }

        questions.push(qObj);
    }

    return { questions, errors };
}

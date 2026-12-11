import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(__dirname, '..')
const schematicPath = path.join(repoRoot, 'hardware', 'Blinkenstar', 'Blinkenstar.kicad_sch')
const pcbPath = path.join(repoRoot, 'hardware', 'Blinkenstar', 'Blinkenstar.kicad_pcb')
const schematicSource = fs.readFileSync(schematicPath, 'utf8')
const pcbSource = fs.readFileSync(pcbPath, 'utf8')

/**
 * Return one complete s-expression block starting at the supplied offset.
 *
 * @param {string} source Source text to scan.
 * @param {number} start Offset of the opening parenthesis.
 * @returns {string} Complete s-expression block.
 */
function readSexprBlock(source, start) {
    assert.equal(source[start], '(', 'expected s-expression block to start with an opening parenthesis')

    let depth = 0
    let inString = false
    let escaped = false

    for (let index = start; index < source.length; index++) {
        const char = source[index]

        if (inString) {
            if (escaped) {
                escaped = false
            } else if (char === '\\') {
                escaped = true
            } else if (char === '"') {
                inString = false
            }
            continue
        }

        if (char === '"') {
            inString = true
        } else if (char === '(') {
            depth++
        } else if (char === ')') {
            depth--
            if (depth === 0) {
                return source.slice(start, index + 1)
            }
        }
    }

    throw new Error('unterminated s-expression block')
}

/**
 * Return the footprint block for a reference designator.
 *
 * @param {string} source KiCad PCB source text.
 * @param {string} reference Reference designator to locate.
 * @returns {string} Footprint s-expression block.
 */
function findFootprintByReference(source, reference) {
    const referenceMarker = `(property "Reference" "${reference}"`
    const referenceIndex = source.indexOf(referenceMarker)
    assert.notEqual(referenceIndex, -1, `expected ${reference} footprint reference to exist`)

    const footprintStart = source.lastIndexOf('(footprint ', referenceIndex)
    assert.notEqual(footprintStart, -1, `expected ${reference} to be inside a footprint block`)
    return readSexprBlock(source, footprintStart)
}

/**
 * Return a pad block from a footprint.
 *
 * @param {string} footprint KiCad footprint source text.
 * @param {string} padName Pad number/name to locate.
 * @returns {string} Pad s-expression block.
 */
function findPad(footprint, padName) {
    const padIndex = footprint.indexOf(`(pad "${padName}"`)
    assert.notEqual(padIndex, -1, `expected pad ${padName} to exist`)
    return readSexprBlock(footprint, padIndex)
}

/**
 * Return the named net assigned to a pad block.
 *
 * @param {string} pad Pad s-expression block.
 * @returns {string} Pad net name.
 */
function findPadNet(pad) {
    const netMatch = pad.match(/\(net (?:\d+ )?"([^"]+)"\)/)
    assert.notEqual(netMatch, null, 'expected pad to have a named net')
    return netMatch[1]
}

/**
 * Escape text for use in a regular expression.
 *
 * @param {string} value Literal text to escape.
 * @returns {string} Regular-expression-safe text.
 */
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Return the net label placed at an exact schematic coordinate.
 *
 * @param {string} source KiCad schematic source text.
 * @param {number} x Label x coordinate in schematic units.
 * @param {number} y Label y coordinate in schematic units.
 * @returns {string} Label text at the requested coordinate.
 */
function findSchematicLabelAt(source, x, y) {
    const labelExpression = new RegExp(`\\(label "([^"]+)"\\s+\\(at ${escapeRegExp(String(x))} ${escapeRegExp(String(y))} `)
    const labelMatch = source.match(labelExpression)
    assert.notEqual(labelMatch, null, `expected schematic label at ${x},${y}`)
    return labelMatch[1]
}

/**
 * Round a schematic coordinate to the resolution KiCad stores, which also removes the floating-point noise of a sum.
 *
 * @param {number} value Coordinate in schematic units.
 * @returns {number} Coordinate rounded to four decimals.
 */
function roundSchematicCoordinate(value) {
    return Number(value.toFixed(4))
}

/**
 * Return the placed schematic symbol block for a reference designator.
 *
 * @param {string} source KiCad schematic source text.
 * @param {string} reference Reference designator to locate.
 * @returns {string} Placed symbol s-expression block.
 */
function findSchematicSymbolByReference(source, reference) {
    const referenceIndex = source.indexOf(`(property "Reference" "${reference}"`)
    assert.notEqual(referenceIndex, -1, `expected ${reference} schematic symbol reference to exist`)

    const symbolStart = source.lastIndexOf('(symbol', referenceIndex)
    assert.notEqual(symbolStart, -1, `expected ${reference} to be inside a symbol block`)
    return readSexprBlock(source, symbolStart)
}

/**
 * Return the name and the sheet position of one pin of a placed schematic symbol.
 *
 * The position is derived from the symbol placement and the embedded library symbol instead of being written
 * down, so a test cannot name one pin and look at the coordinate of another.
 *
 * @param {string} source KiCad schematic source text.
 * @param {string} reference Reference designator of the placed symbol.
 * @param {string} pinNumber Pin number to locate.
 * @returns {{ name: string, x: number, y: number }} Pin name and connection point on the sheet.
 */
function findSchematicPin(source, reference, pinNumber) {
    const symbol = findSchematicSymbolByReference(source, reference)
    const placement = symbol.match(/\(lib_id "([^"]+)"\)\s+\(at (-?[\d.]+) (-?[\d.]+) (-?[\d.]+)\)/)
    assert.notEqual(placement, null, `expected ${reference} to have a library id and a position`)
    // Only the plain placement is handled. Fail instead of guessing if the symbol is ever rotated or mirrored.
    assert.equal(Number(placement[4]), 0, `expected ${reference} to be placed without rotation`)
    assert.doesNotMatch(symbol, /\(mirror /, `expected ${reference} to be placed without mirroring`)

    // KiCad embeds a symbol that differs from its library under a separate name and points to it with lib_name.
    const libraryName = symbol.match(/\(lib_name "([^"]+)"\)/)?.[1] ?? placement[1]
    const libraryStart = source.indexOf(`(symbol "${libraryName}"`)
    assert.notEqual(libraryStart, -1, `expected the schematic to embed the library symbol ${libraryName}`)
    const librarySymbol = readSexprBlock(source, libraryStart)

    const numberIndex = librarySymbol.indexOf(`(number "${pinNumber}"`)
    assert.notEqual(numberIndex, -1, `expected ${reference} to have a pin ${pinNumber}`)
    const pin = readSexprBlock(librarySymbol, librarySymbol.lastIndexOf('(pin ', numberIndex))
    const pinPosition = pin.match(/\(at (-?[\d.]+) (-?[\d.]+) /)
    const pinName = pin.match(/\(name "([^"]*)"/)
    assert.notEqual(pinPosition, null, `expected pin ${pinNumber} of ${reference} to have a position`)
    assert.notEqual(pinName, null, `expected pin ${pinNumber} of ${reference} to have a name`)

    return {
        name: pinName[1],
        x: roundSchematicCoordinate(Number(placement[2]) + Number(pinPosition[1])),
        // Library symbols have their Y axis pointing up, the sheet has it pointing down.
        y: roundSchematicCoordinate(Number(placement[3]) - Number(pinPosition[2]))
    }
}

/**
 * Return the far end of the one wire that starts or ends at a schematic coordinate.
 *
 * @param {string} source KiCad schematic source text.
 * @param {number} x Wire end x coordinate in schematic units.
 * @param {number} y Wire end y coordinate in schematic units.
 * @returns {{ x: number, y: number }} Other end of the wire.
 */
function findSchematicWireEndFrom(source, x, y) {
    const wireExpression = /\(wire\s+\(pts\s+\(xy (-?[\d.]+) (-?[\d.]+)\)\s+\(xy (-?[\d.]+) (-?[\d.]+)\)/g
    const farEnds = []

    for (const wireMatch of source.matchAll(wireExpression)) {
        const [x1, y1, x2, y2] = wireMatch.slice(1).map(Number)

        if (x1 === x && y1 === y) {
            farEnds.push({ x: x2, y: y2 })
        } else if (x2 === x && y2 === y) {
            farEnds.push({ x: x1, y: y1 })
        }
    }

    assert.equal(farEnds.length, 1, `expected exactly one wire to end at ${x},${y}`)
    return farEnds[0]
}

/**
 * Verify that the mounted audio jack keeps the transfer input and source ground electrically referenced.
 */
test('audio jack footprint connects the routed input contact and sleeve ground', () => {
    const jack = findFootprintByReference(pcbSource, 'J1')

    assert.equal(findPadNet(findPad(jack, 'RING')), 'Net-(J1-PadS)')
    assert.equal(findPadNet(findPad(jack, 'SLEEVE')), 'GND')
})

/**
 * Verify that schematic and layout agree on the nets of the audio input pin and of the last matrix column pin.
 */
test('schematic and layout route the audio input to ATtiny PA0 (ADC6) and matrix column 8 to PD7', () => {
    const microcontroller = findFootprintByReference(pcbSource, 'U2')
    // Pins of the TQFP-32 package. The modem samples ADC6, which is PA0; the display drives all of port D, PD7 included.
    const expectedPins = [
        { number: '19', name: 'PA0', label: 'AVR_AUDIO_IN' },
        { number: '11', name: 'PD7', label: 'C8' }
    ]

    for (const expected of expectedPins) {
        const pin = findSchematicPin(schematicSource, 'U2', expected.number)
        // Each pin has a short wire with the net label at its far end.
        const labelPosition = findSchematicWireEndFrom(schematicSource, pin.x, pin.y)
        const label = findSchematicLabelAt(schematicSource, labelPosition.x, labelPosition.y)

        assert.equal(pin.name, expected.name, `name of U2 pin ${expected.number}`)
        assert.equal(label, expected.label, `schematic label at ${expected.name}`)
        // The layout stores the net of a label on the root sheet with the sheet path in front.
        assert.equal(findPadNet(findPad(microcontroller, expected.number)), `/${expected.label}`, `layout net at U2 pad ${expected.number}`)
    }
})

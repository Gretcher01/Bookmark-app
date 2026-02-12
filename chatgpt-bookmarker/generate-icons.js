/**
 * Icon Generator Script
 * Generates PNG icons from the SVG source at 16, 48, and 128px.
 * 
 * Usage: node generate-icons.js
 * Requires: npm install sharp
 */
const fs = require('fs');
const path = require('path');

// Try to use sharp, otherwise create simple data-URL pngs
async function generateIcons() {
    try {
        const sharp = require('sharp');
        const svgPath = path.join(__dirname, 'icons', 'icon.svg');
        const svgBuffer = fs.readFileSync(svgPath);

        const sizes = [16, 48, 128];
        for (const size of sizes) {
            await sharp(svgBuffer)
                .resize(size, size)
                .png()
                .toFile(path.join(__dirname, 'icons', `icon${size}.png`));
            console.log(`✓ Generated icon${size}.png`);
        }
        console.log('Done!');
    } catch (err) {
        console.log('sharp not available, generating fallback PNG icons...');
        generateFallbackIcons();
    }
}

/**
 * Fallback: generate minimal valid PNG files.
 * These are simple solid-color PNGs that can be replaced later with proper icons.
 */
function generateFallbackIcons() {
    const sizes = [16, 48, 128];

    for (const size of sizes) {
        // Create a minimal valid PNG with the correct dimensions
        const png = createMinimalPng(size);
        const outPath = path.join(__dirname, 'icons', `icon${size}.png`);
        fs.writeFileSync(outPath, png);
        console.log(`✓ Generated fallback icon${size}.png (${size}x${size})`);
    }
    console.log('Done! (Replace these with proper icons before publishing)');
}

/**
 * Create a minimal valid PNG buffer with an amber/gold color.
 * This creates the simplest possible valid PNG.
 */
function createMinimalPng(size) {
    // PNG signature
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

    // IHDR chunk
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(size, 0);  // width
    ihdrData.writeUInt32BE(size, 4);  // height
    ihdrData.writeUInt8(8, 8);        // bit depth
    ihdrData.writeUInt8(2, 9);        // color type (RGB)
    ihdrData.writeUInt8(0, 10);       // compression
    ihdrData.writeUInt8(0, 11);       // filter
    ihdrData.writeUInt8(0, 12);       // interlace
    const ihdr = createChunk('IHDR', ihdrData);

    // IDAT chunk - raw image data (amber star on navy background)
    const rawData = createStarImageData(size);
    const zlib = require('zlib');
    const compressed = zlib.deflateSync(rawData);
    const idat = createChunk('IDAT', compressed);

    // IEND chunk
    const iend = createChunk('IEND', Buffer.alloc(0));

    return Buffer.concat([signature, ihdr, idat, iend]);
}

/**
 * Create raw pixel data for a star icon.
 */
function createStarImageData(size) {
    const rows = [];
    const cx = size / 2;
    const cy = size / 2;
    const outerR = size * 0.4;
    const innerR = size * 0.16;
    const cornerR = size * 0.22; // rounded corner radius
    const points = 5;

    for (let y = 0; y < size; y++) {
        const row = Buffer.alloc(1 + size * 3); // filter byte + RGB
        row[0] = 0; // no filter

        for (let x = 0; x < size; x++) {
            const offset = 1 + x * 3;

            // Check if within rounded rect
            const inRect = isInRoundedRect(x, y, size, cornerR);

            if (!inRect) {
                // Transparent (white for RGB since no alpha)
                row[offset] = 255;
                row[offset + 1] = 255;
                row[offset + 2] = 255;
            } else if (isInStar(x, y, cx, cy, outerR, innerR, points)) {
                // Star color: amber #F59E0B
                row[offset] = 245;
                row[offset + 1] = 158;
                row[offset + 2] = 11;
            } else {
                // Background: dark navy #1e293b
                row[offset] = 30;
                row[offset + 1] = 41;
                row[offset + 2] = 59;
            }
        }
        rows.push(row);
    }
    return Buffer.concat(rows);
}

function isInRoundedRect(x, y, size, r) {
    if (x < 0 || x >= size || y < 0 || y >= size) return false;

    // Check corners
    if (x < r && y < r) return dist(x, y, r, r) <= r;
    if (x >= size - r && y < r) return dist(x, y, size - r - 1, r) <= r;
    if (x < r && y >= size - r) return dist(x, y, r, size - r - 1) <= r;
    if (x >= size - r && y >= size - r) return dist(x, y, size - r - 1, size - r - 1) <= r;

    return true;
}

function dist(x1, y1, x2, y2) {
    return Math.sqrt((x1 - x2) ** 2 + (y1 - y2) ** 2);
}

function isInStar(x, y, cx, cy, outerR, innerR, points) {
    const dx = x - cx;
    const dy = y - cy;
    const angle = Math.atan2(dy, dx);
    const distance = Math.sqrt(dx * dx + dy * dy);

    // Calculate the radius at this angle for a star shape
    const numPoints = points * 2;
    const segmentAngle = (Math.PI * 2) / numPoints;
    // Rotate so top point is at top
    const adjustedAngle = angle + Math.PI / 2;
    const normalizedAngle = ((adjustedAngle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    const segment = normalizedAngle / segmentAngle;
    const segmentFraction = segment - Math.floor(segment);

    const isOuter = Math.floor(segment) % 2 === 0;
    let r1, r2;
    if (isOuter) {
        r1 = outerR;
        r2 = innerR;
    } else {
        r1 = innerR;
        r2 = outerR;
    }

    const starRadius = r1 + (r2 - r1) * segmentFraction;
    return distance <= starRadius;
}

function createChunk(type, data) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);

    const typeBuffer = Buffer.from(type, 'ascii');
    const crcData = Buffer.concat([typeBuffer, data]);

    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(crcData), 0);

    return Buffer.concat([length, typeBuffer, data, crc]);
}

// CRC32 implementation
function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i];
        for (let j = 0; j < 8; j++) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

generateIcons();

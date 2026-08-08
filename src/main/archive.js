const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const Seven = require('node-7z');
const sevenBin = require('7zip-bin');

// 7zip-bin resolves inside app.asar once packaged; the binary is unpacked by
// electron-builder (see asarUnpack), so point at the unpacked copy.
const bin7z = sevenBin.path7za.replace('app.asar', 'app.asar.unpacked');

/**
 * The bundled 7za covers zip (including .z01 split volumes), 7z, tar and xz,
 * but it is the reduced build with no RAR support. Online Fix archives are
 * often RAR, so those go through node-unrar-js instead.
 */
function extractWith7z(archivePath, destination, password) {
  return new Promise((resolve, reject) => {
    const options = { $bin: bin7z, overwrite: 'a', yes: true };
    if (password) options.password = password;

    const stream = Seven.extractFull(archivePath, destination, options);

    let stderr = '';
    stream.on('data', () => {});
    stream.on('error', (err) => reject(new Error(`Extraction failed: ${err.message}${stderr ? ` (${stderr})` : ''}`)));
    stream.on('end', () => resolve());
    if (stream.stderr) stream.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  });
}

async function extractRar(archivePath, destination, password) {
  const { createExtractorFromData } = require('node-unrar-js');

  const data = await fsp.readFile(archivePath);
  const extractor = await createExtractorFromData({
    data: Uint8Array.from(data).buffer,
    password: password || undefined
  });

  const extracted = extractor.extract();
  for (const file of extracted.files) {
    if (file.fileHeader.flags.directory) continue;

    const target = path.join(destination, file.fileHeader.name);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    if (file.extraction) await fsp.writeFile(target, Buffer.from(file.extraction));
  }
}

/**
 * Extracts an archive with full paths, preserving directory structure.
 * `password` is optional (Online Fix archives use "online-fix.me").
 */
async function extract(archivePath, destination, password) {
  await fsp.mkdir(destination, { recursive: true });

  if (path.extname(archivePath).toLowerCase() === '.rar') {
    return extractRar(archivePath, destination, password);
  }
  return extractWith7z(archivePath, destination, password);
}

// Volume siblings of an archive: same base name, different extension.
// e.g. "fix.zip" -> fix.z01, fix.z02, fix.zip.001 ...
function volumeSiblings(files, archivePath) {
  const base = path.basename(archivePath, path.extname(archivePath)).toLowerCase();
  const archiveName = path.basename(archivePath).toLowerCase();
  return files.filter((file) => {
    const name = path.basename(file).toLowerCase();
    if (name === archiveName) return false;
    return name.startsWith(base + '.');
  });
}

module.exports = { extract, volumeSiblings, ARCHIVE_EXT: ['.zip', '.rar', '.7z'] };

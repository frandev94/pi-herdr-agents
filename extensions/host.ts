/** omp ships as one compiled binary, so its process path ends in omp or omp.exe; Pi runs on Node or Bun. */
export function isOmpHost(execPath = process.execPath) {
  return /(?:^|[\\/])omp(?:\.exe)?$/i.test(execPath);
}

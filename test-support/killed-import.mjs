// Child process: dies abruptly after its first commit of new content.
import { createImporter } from '../src/dataset-import/importer.mjs';

const [dataDir, archive] = process.argv.slice(2);
if (archive) {
  let commits = 0;
  await createImporter({
    dataDir,
    commit: async (save) => {
      const result = await save();
      if (!result.existing && ++commits) process.exit(7);
      return result;
    },
  }).importArchive({ archive, folder: 'Set', rights: 'private-use' });
}

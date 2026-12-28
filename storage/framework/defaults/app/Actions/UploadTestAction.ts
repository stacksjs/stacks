import { Action } from '@stacksjs/actions/runtime'
import { isLocalDeployment } from '@stacksjs/env'
import { response } from '@stacksjs/router'

const SAFE_TEST_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'txt', 'csv'])
const MAX_UPLOAD_TEST_BYTES = 10 * 1024 * 1024

interface UploadTestFile {
  name?: string
  mimeType?: string
  extension?: string
  getSize: () => number
  isImage: () => boolean
  storePublicly: (dir: string) => Promise<string>
}

interface UploadTestRequest {
  file: (key: string) => UploadTestFile | null | undefined
  hasFile: (key: string) => boolean
  get: <T = unknown>(key: string, defaultValue?: T) => T
}

export default new Action({
  name: 'Upload Test',
  description: 'Test file upload to public directory (local development only)',

  async handle(request?: UploadTestRequest) {
    if (!isLocalDeployment()) {
      return response.json({ success: false, message: 'Upload test endpoint is only available in local development.' }, 404)
    }

    if (!request) {
      return { success: false, message: 'No request provided' }
    }

    // Check if file was uploaded
    if (!request.hasFile('file')) {
      return { success: false, message: 'No file uploaded' }
    }

    const file = request.file('file')
    if (!file) {
      return { success: false, message: 'File is empty' }
    }

    const size = Number(file.getSize?.() ?? 0)
    if (size <= 0 || size > MAX_UPLOAD_TEST_BYTES) {
      return { success: false, message: 'File must be between 1 byte and 10 MB.' }
    }

    const ext = String(file.extension ?? '').toLowerCase().replace(/^\./, '')
    if (!SAFE_TEST_EXTENSIONS.has(ext)) {
      return { success: false, message: `Unsupported file extension: ${ext || '(none)'}` }
    }

    // Restrict optional directory to a single safe segment under uploads.
    const rawDir = String(request.get('directory', 'uploads') ?? 'uploads').trim()
    const directory = /^[a-z0-9_-]{1,64}$/i.test(rawDir) ? rawDir : 'uploads'

    try {
      // Store to public directory using UploadedFile methods. storePublicly
      // malware-scans the bytes first and throws instead of writing
      // (stacksjs/stacks#3328).
      const path = await file.storePublicly(directory)

      return {
        success: true,
        message: 'File uploaded successfully',
        data: {
          path,
          name: file.name,
          size: file.getSize(),
          mimeType: file.mimeType,
          extension: file.extension,
          isImage: file.isImage(),
          url: `/storage/${path}`,
        },
      }
    }
    catch (error) {
      const refused = (error as { code?: string })?.code
      return {
        success: false,
        message: refused === 'MALWARE_DETECTED' || refused === 'MALWARE_SCAN_FAILED'
          ? (error as Error).message
          : 'Upload failed',
      }
    }
  },
})

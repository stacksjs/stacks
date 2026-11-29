import { Action } from '@stacksjs/actions/runtime'

interface Request {
  file: (key: string) => any
  hasFile: (key: string) => boolean
  get: (key: string, defaultValue?: any) => any
}

export default new Action({
  name: 'Upload Test',
  description: 'Test file upload to public directory',

  async handle(request?: Request) {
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

    // Get optional directory from request
    const directory = request.get('directory', 'uploads')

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
          : error instanceof Error ? error.message : 'Upload failed',
      }
    }
  },
})

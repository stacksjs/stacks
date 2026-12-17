import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { requireDashboardFileDiskAccess } from './file-manager'
import { dashboardFileFailure } from './file-response'
import { transformDashboardImage } from './file-transform'

export default new Action({
  name: 'FileTransformAction',
  description: 'Transforms a stored raster image (resize, format, quality, rotate, flip/flop, visual effect) into a non-destructive copy.',
  method: 'POST',
  async handle(request: RequestInstance) {
    try {
      const disk = String(request.get('disk', 'public'))
      const denied = await requireDashboardFileDiskAccess(request, disk)
      if (denied)
        return denied
      const transformed = await transformDashboardImage({
        disk,
        path: request.get('path'),
        width: request.get('width'),
        height: request.get('height'),
        fit: request.get('fit'),
        format: request.get('format'),
        quality: request.get('quality'),
        rotate: request.get('rotate'),
        flip: request.get('flip'),
        flop: request.get('flop'),
        effect: request.get('effect'),
        outputName: request.get('outputName'),
      })
      return response.json(transformed, 201)
    }
    catch (error) {
      return dashboardFileFailure(error, 'The image could not be transformed.', 'FileTransformAction')
    }
  },
})

import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { positiveIdOrNull } from '@stacksjs/validation/input'

export default new Action({
  name: 'FetchProductAction',
  description: 'Fetch a product sold as a one-time payment',
  method: 'GET',
  async handle(request: RequestInstance) {
    const productId = positiveIdOrNull(request.getParam('id'))
    const product = productId === null ? undefined : await PaymentProduct.find(productId)
    if (!product)
      return response.notFound('Product not found')

    return response.json(product)
  },
})

import { Action } from '@stacksjs/actions/runtime'
import { shippings } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { shippingMethodError } from './shipping-input'

export default new Action({
  name: 'ShippingMethod Store',
  description: 'ShippingMethod Store ORM Action',
  method: 'POST',
  model: ShippingMethod,
  async handle(request: RequestInstance) {
    const error = shippingMethodError(request, true)
    if (error)
      return error

    await request.validate()
    const data = await request.all()

    const model = await shippings.methods.store(data)

    return response.json(model)
  },
})

import { Action } from '@stacksjs/actions/runtime'

import { shippings } from '@stacksjs/commerce'

import { response } from '@stacksjs/router'
import { deliveryRouteError } from './shipping-input'

export default new Action({
  name: 'DeliveryRoute Store',
  description: 'DeliveryRoute Store ORM Action',
  method: 'POST',
  model: DeliveryRoute,
  async handle(request: RequestInstance) {
    const error = deliveryRouteError(request)
    if (error)
      return error

    await request.validate()
    const data = await request.all()
    try {
      const model = await shippings.routes.store(data)

      return response.json(model)
    }
    catch (error) {
      if (error instanceof shippings.routes.DeliveryRouteInputError)
        return response.json({ message: error.message }, 422)
      throw error
    }
  },
})

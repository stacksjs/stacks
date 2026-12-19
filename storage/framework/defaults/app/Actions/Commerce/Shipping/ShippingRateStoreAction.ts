import { Action } from '@stacksjs/actions/runtime'
import { shippings } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { shippingRateError } from './shipping-input'

export default new Action({
  name: 'ShippingRate Store',
  description: 'ShippingRate Store ORM Action',
  method: 'POST',
  model: ShippingRate,
  async handle(request: RequestInstance) {
    const error = shippingRateError(request)
    if (error)
      return error

    await request.validate()
    const data = await request.all()

    try {
      const model = await shippings.rates.store(data)

      return response.json(model)
    }
    catch (error) {
      if (error instanceof shippings.rates.ShippingRateInputError)
        return response.json({ message: error.message }, 422)
      throw error
    }
  },
})

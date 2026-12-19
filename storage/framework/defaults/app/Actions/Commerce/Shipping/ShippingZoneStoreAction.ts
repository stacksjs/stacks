import { Action } from '@stacksjs/actions/runtime'
import { shippings } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { shippingZoneError } from './shipping-input'

export default new Action({
  name: 'ShippingZone Store',
  description: 'ShippingZone Store ORM Action',
  method: 'POST',
  model: ShippingZone,
  async handle(request: RequestInstance) {
    const error = shippingZoneError(request)
    if (error)
      return error

    await request.validate()
    const data = await request.all()

    const model = await shippings.zones.store(data)

    return response.json(model)
  },
})

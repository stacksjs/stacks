/**
 * A program whose first database call is a model's, with nothing else having
 * touched the database: a compiled desktop app's first request, or a script.
 */
import { defineModel } from '../../src/define-model'

const Note = defineModel({
  name: 'Note',
  table: 'notes',
  attributes: { body: { fillable: true } },
} as const)

console.log(JSON.stringify(Note.orderBy('id').get().map(note => note.toJSON())))

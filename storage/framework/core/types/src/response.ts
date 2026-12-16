export interface ResponseInstance {
  json: (data: unknown, status?: number) => ResponseData
  success: (data: unknown) => ResponseData
  created: (data: unknown) => ResponseData
  noContent: () => ResponseData
  error: (message: string, status: number) => ResponseData
  forbidden: (message: string) => ResponseData
  unauthorized: (message: string) => ResponseData
  notFound: (message: string) => ResponseData
}

export interface ResponseData {
  status: number
  headers: { [key: string]: string }
  body: string
}

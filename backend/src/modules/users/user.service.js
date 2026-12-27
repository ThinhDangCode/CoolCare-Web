export class UserService {
  constructor(repository) {
    this.repository = repository
  }
  list(filters) {
    return this.repository.list(filters)
  }
  changeStatus(id, status, actorId) {
    return this.repository.changeStatus(id, status, actorId)
  }
  transferPhone(id, actorId, input) {
    return this.repository.transferPhone(id, actorId, input)
  }
}

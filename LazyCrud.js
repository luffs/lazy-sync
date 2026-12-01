import Sequelize from 'sequelize'
// Sequelize's own helpers for preparing a find: the bulk queries below are built the way findAll builds its one
import Utils from 'sequelize/lib/utils'

let db = {}
let sequelize = null
let changeListener = (session, { created, related, updated, deleted, zombies }) => {}

export const crud = {
  init (dbInstance, dbModels, changeCallback) {
    db = dbModels
    sequelize = dbInstance
    changeListener = changeCallback
  },
  addMember: async function (session, { model, entryId, memberModel, memberEntryId }) {
    return addOrRemoveMember(session, 'add', { model, entryId, memberModel, memberEntryId })
  },
  removeMember: async function (session, { model, entryId, memberModel, memberEntryId }) {
    return addOrRemoveMember(session, 'remove', { model, entryId, memberModel, memberEntryId })
  },
  count: async function (session, { model, search = {} }) {
    const include = []
    const where = searchToWhere({ model, search, include })
    return db[model].count({ where, include })
  },
  create: async function (session, { model, objValues }) {
    const newEntry = await db[model].create(objValues)
    const entryId = newEntry.id
    // awaited: whoever hears of the new entry can ask for its members right away
    await Promise.all(Object.keys(objValues)
      .filter(memberModel => {
        const association = db[model].associations[memberModel]
        return association && ['BelongsToMany', 'HasMany'].includes(association.associationType)
      })
      .map(memberModel => this.setMembers(session, {
        model,
        entryId,
        memberModel,
        memberEntryIds: objValues[memberModel]
      })))
    // TODO prevent duplicate events from calling both setMembers and this
    changeListener(session, {
      created: [
        [model, [entryId]]
      ]
    })
    return newEntry
  },
  bulkCount: async function (session, { model, searches = [] }) {
    const bulkSelectQuery = generateBulkSelectQuery({ model, order: [], searches, isCount: true })
    const rows = await sequelize.query(bulkSelectQuery, { type: Sequelize.QueryTypes.SELECT })
    if (rows.length === searches.length) {
      const results = []
      rows.forEach(row => {
        const { queryindex } = row
        const found = parseInt(row.found, 10) // string in postgres, number in mysql
        const validQueryIndex = (queryindex < searches.length) && (results[queryindex] === undefined)
        const validResult = typeof found === 'number'
        if (validQueryIndex && validResult) {
          results[queryindex] = found
        } else {
          throw new Error('Count error, invalid result')
        }
      })
      return results
    } else {
      throw new Error('Count error, result.length mismatch')
    }
  },
  bulkFind: async function (session, { model, searches = [], limit = undefined, offset = 0, order = [] }) {
    const bulkSelectQuery = generateBulkSelectQuery({ model, searches, limit, offset, order })
    const rows = await sequelize.query(bulkSelectQuery, { type: Sequelize.QueryTypes.SELECT })
    const results = searches.map(() => [])
    rows.forEach(({ id, queryindex }) => {
      results[queryindex].push(id)
    })
    return results.map(ids => Array.from(new Set(ids)))
  },
  find: async function (session, { model, search = {}, limit = undefined, offset = 0, order = [] }) {
    const attributes = ['id']
    const include = []

    // order by name by default, if model has name field
    if (!Array.isArray(order) || order.length === 0) {
      order = db[model].getAttributes().name ? ['name'] : []
    } else if (Array.isArray(order[0])) {
      // 'Locations' to db.Locations etc
      const orderFirstArgument = order[0][0]
      if (db[orderFirstArgument]) {
        order[0][0] = db[orderFirstArgument]
        include.push({
          model: db[orderFirstArgument],
          attributes: []
        })
      }
    }

    const where = searchToWhere({ model, search, include })
    const rows = await db[model].findAll({ attributes, where, limit, offset, order, include })
    const ids = rows.map(row => row.id)
    return Array.from(new Set(ids))
  },
  get: async function (session, { model, entryIds = [] }) {
    const where = { id: entryIds }
    return db[model].findAll({ where })
  },
  order: async function (session, { model, entryIds = [], order = [] }) {
    // TODO validate array of ids and has access...
    await Promise.all(
      entryIds.map((id, index) => {
        return db[model].update({ order: order[index] }, { where: { id } })
      })
    )
    changeListener(session, {
      updated: entryIds.map((entryId, index) => [model, [entryId], { order: order[index] }])
    })
  },
  setMembers: async function (session, { model, entryId, memberModel, memberEntryIds }) {
    const parentModel = db[model]
    const association = parentModel.associations[memberModel]
    const { associationType, foreignKey } = association

    if (['BelongsToMany', 'HasMany'].includes(associationType)) {
      const setAccessor = association.accessors.set
      const getAccessor = association.accessors.get
      const parentEntry = await parentModel.findByPk(entryId)

      if (associationType === 'BelongsToMany') {
        // TODO don't emit if nothing has changed
        const updateMembers = await parentEntry[setAccessor](memberEntryIds)
        changeListener(session, {
          related: [
            [model],
            [memberModel]
          ]
        })
        return updateMembers
      } else if (associationType === 'HasMany') {
        const oldMembers = await parentEntry[getAccessor]({ attributes: ['id'] })
        const oldMemberIds = oldMembers.map(entry => entry.id)

        const removedEntries = oldMemberIds.filter(id => !memberEntryIds.includes(id))
        const addedEntries = memberEntryIds.filter(id => !oldMemberIds.includes(id))

        const updateMember = await parentEntry[setAccessor](memberEntryIds)

        // TODO get exact updatedAt from db. updateMember.updatedAt is old, not modified
        const updatedAt = new Date().toISOString()

        changeListener(session, {
          related: [
            [model],
            [memberModel]
          ],
          updated: [
            [memberModel, removedEntries, { [foreignKey]: null, updatedAt }],
            [memberModel, addedEntries, { [foreignKey]: entryId, updatedAt }]
          ]
        })
        return updateMember
      }
    } else {
      throw new Error(`${model} & ${memberModel} are not related`)
    }
  },
  update: async function (session, { model, entryId, objValues }) {
    const objEntry = await db[model].findByPk(entryId)

    // Don't allow changing relation by setting parent Id directly (ex. use MediaFolders instead of MediaFolderId)
    // Cancel that, since it this won't work when model is related to self, like Posts might have a PostId
    /* Object.keys(objValues).forEach(key => {
      if (key.endsWith('Id')) {
        delete objValues[key]
      }
    }) */

    const memberFields = Object.keys(objValues)
      .filter(memberModel => {
        const association = db[model].associations[memberModel]
        return association && ['BelongsToMany', 'HasMany'].includes(association.associationType)
      })

    const updateMembersPromises = memberFields.map(memberModel => {
      const memberEntryIds = objValues[memberModel]
      delete objValues[memberModel]
      // TODO don't call unless changed?
      return this.setMembers(session, {
        model,
        entryId: objEntry.id,
        memberModel,
        memberEntryIds
      })
    })
    await Promise.all(updateMembersPromises)
    objEntry.set(objValues)
    // asked before the save, which forgets it
    const changedFields = objEntry.changed() || []
    const updatedEntry = await objEntry.save()
    if (changedFields.length > 0) {
      const changed = {}
      changedFields.forEach(field => {
        changed[field] = updatedEntry[field]
      })
      if (updatedEntry.updatedAt !== undefined) {
        changed.updatedAt = updatedEntry.updatedAt
      }
      changeListener(session, {
        updated: [
          [model, [entryId], changed]
        ]
      })
    }
    return updatedEntry
  },
  delete: async function (session, { model, entryId }) {
    const objEntry = await db[model].findByPk(entryId)
    const result = await objEntry.destroy()
    changeListener(session, {
      deleted: [
        [model, [entryId]]
      ]
    })
    return result
  },
  restore: async function (session, { model, entryId }) {
    const objEntry = await db[model].findByPk(entryId, { paranoid: false })
    const result = await objEntry.restore()
    changeListener(session, {
      zombies: [
        [model, [entryId]]
      ]
    })
    return result
  }
}

async function addOrRemoveMember (session, accessorStr, { model, entryId, memberModel, memberEntryId }) {
  const association = db[model].associations[memberModel]
  const { associationType, foreignKey } = association
  const parentEntry = await db[model].findByPk(entryId)

  if (associationType === 'BelongsToMany') {
    const accessor = association.accessors[accessorStr]
    const updatedParent = await parentEntry[accessor](memberEntryId)
    changeListener(session, {
      related: [
        [model],
        [memberModel]
      ]
    })
    return updatedParent
  } else if (associationType === 'HasMany') {
    const accessor = association.accessors[accessorStr]
    const updatedParent = await parentEntry[accessor](memberEntryId)

    const updatedAt = new Date().toISOString()
    const change = { [foreignKey]: accessorStr === 'add' ? entryId : null, updatedAt }
    changeListener(session, {
      related: [
        [model],
        [memberModel]
      ],
      updated: [
        [memberModel, [memberEntryId], change]
      ]
    })
    return updatedParent
  }
  throw new Error(`${model} & ${memberModel} are not in a many-to-many relationship`)
}

// A search is a Sequelize where clause sent as JSON, with two additions:
//
//   operator names as keys         { id: { gt: 1 } }, { or: [{ id: 1 }, { id: 2 }] }
//   a related model's name as key  { Systems: 3 }, { Displays: [1, 2] }, { Displays: { name: { like: 'a%' } } }
//
// The second finds the entries that belong to those: for the parent in a has-many it is that parent's foreign
// key here, for a many-to-many a join. Returns the where clause and adds the joins it needs to `include`.
// A model related both ways is taken as the parent.
function searchToWhere ({ model, search, include }) {
  const where = {}
  if (!search || typeof search !== 'object') {
    return where
  }
  Object.keys(search).forEach(field => {
    where[Sequelize.Op[field] || field] = resolveOps(model, search[field])
  })
  Object.keys(search).forEach(key => {
    const association = (db[key] && db[key].associations[model]) || {}
    const { associationType, foreignKey } = association
    if (associationType === 'HasMany') {
      where[foreignKey] = where[key]
      delete where[key]
    } else if (associationType === 'BelongsToMany') {
      const parentSearch = search[key]
      // it may be joined already, to order by
      let inc = include.find(inc => inc.model === db[key])
      if (!inc) {
        inc = { model: db[key], attributes: ['id'] }
        include.push(inc)
      }
      inc.required = true
      inc.where = parentSearch && typeof parentSearch === 'object' && !Array.isArray(parentSearch)
        ? resolveOps(key, parentSearch)
        : { id: parentSearch }
      delete where[key]
    }
  })
  return where
}

// Operator names to Sequelize's operators, all the way down. A string that is the name of one of the model's
// columns is that column: { updatedAt: { gt: 'createdAt' } }
function resolveOps (model, search) {
  if (Array.isArray(search)) {
    return search.map(subSearch => resolveOps(model, subSearch))
  }
  if (search && typeof search === 'object') {
    const resolved = {}
    Object.keys(search).forEach(opOrField => {
      resolved[Sequelize.Op[opOrField] || opOrField] = resolveOps(model, search[opOrField])
    })
    return resolved
  }
  if (typeof search === 'string' && db[model].getAttributes()[search]) {
    return Sequelize.col(search)
  }
  return search
}

// Many searches of one model as one statement: a SELECT each, numbered, joined by UNION.
function generateBulkSelectQuery ({ model, searches, order, limit, offset, isCount = false }) {
  const orderInclude = []

  if (isCount) {
    order = []
  } else if (!Array.isArray(order) || order.length === 0) {
    // order by name by default, if model has name field
    order = db[model].getAttributes().name ? ['name'] : []
  } else if (Array.isArray(order[0])) {
    // 'Locations' to object in db['Locations'] etc
    const orderFirstArgument = order[0][0]
    if (db[orderFirstArgument]) {
      order[0][0] = db[orderFirstArgument]
      orderInclude.push({
        model: db[orderFirstArgument],
        attributes: []
      })
    }
  }

  const dbModel = db[model]
  const { queryGenerator } = dbModel
  const sqlQueries = searches
    .map((search, queryindex) => {
      // lowercase: postgres hands column names back in lowercase
      const attributes = [[Sequelize.literal(String(queryindex)), 'queryindex']]
      if (isCount) {
        // distinct: a join gives an entry a row per match
        const id = `${queryGenerator.quoteIdentifier(dbModel.name)}.${queryGenerator.quoteIdentifier('id')}`
        attributes.push([Sequelize.literal(`COUNT(DISTINCT(${id}))`), 'found'])
      } else {
        attributes.push('id')
        // Fetch attributes used for ordering. Well, unless attr is 'id' since it's already added
        order.forEach(item => {
          if (Array.isArray(item) && typeof item[0] === 'string' && item[0] !== 'id') {
            attributes.push(item[0])
          }
        })
      }

      // its own joins: one search's must not narrow the next
      const include = orderInclude.map(inc => ({ ...inc }))
      const where = searchToWhere({ model, search, include })
      // raw: nothing is added to what is selected (a count has no id column)
      return generateSelectQuery(dbModel, { where, order, limit, offset, include, attributes, raw: true })
    })

  return sqlQueries
    .map(sqlQuery => {
      // remove last semicolon and wrap in parentheses
      return `(${sqlQuery.slice(0, -1)})`
    })
    .join(' UNION ')
}

// The SELECT that dbModel.findAll(options) would run, as text. This is findAll up to the point where it runs
// the query (sequelize/lib/model.js), hooks left out: scopes, joins, attributes and soft deletes are all
// applied as there. It uses Sequelize's private methods, so check it against findAll when Sequelize is raised.
function generateSelectQuery (dbModel, options) {
  const tableNames = {}
  tableNames[dbModel.getTableName(options)] = true
  options = Utils.cloneDeep(options)

  dbModel._injectScope(options)
  dbModel._conformIncludes(options, dbModel)
  dbModel._expandAttributes(options)
  dbModel._expandIncludeAll(options)

  options.originalAttributes = dbModel._injectDependentVirtualAttributes(options.attributes)

  if (options.include) {
    options.hasJoin = true
    dbModel._validateIncludedElements(options, tableNames)
  }

  Utils.mapFinderOptions(options, dbModel)
  options = dbModel._paranoidClause(dbModel, options)

  const selectOptions = { ...options, tableNames: Object.keys(tableNames) }
  return dbModel.queryGenerator.selectQuery(dbModel.getTableName(selectOptions), selectOptions, dbModel)
}

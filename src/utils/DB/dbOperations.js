
const { queryDb } = require('../../env/db');

async function getCategories() {
  return await queryDb('SELECT * FROM Categories');
}

async function getCategoryById(id) {
  return await queryDb(`SELECT * FROM Categories WHERE id = @id`, [id]);
}

async function createCategory(name) {
  return await queryDb(`INSERT INTO Categories (name) VALUES (@name)`, [name]);
}

async function updateCategory(id, name) {
  return await queryDb(`UPDATE Categories SET name = @name WHERE id = @id`, [name, id]);
}

async function deleteCategory(id) {
  return await queryDb(`DELETE FROM Categories WHERE id = @id`, [id]);
}

module.exports = {
  getCategories,
  getCategoryById,
  createCategory,
  updateCategory,
  deleteCategory
};

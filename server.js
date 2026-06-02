const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const path = require('path');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

// Подключение к PostgreSQL
const pool = new Pool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
});

// Проверка подключения
pool.connect((err, client, release) => {
    if (err) {
        console.error('Ошибка подключения к PostgreSQL:', err.stack);
    } else {
        console.log('✅ Подключено к PostgreSQL');
        release();
    }
});

// ============= API ENDPOINTS =============

// Получить все товары
app.get('/api/products', async (req, res) => {
    try {
        const { category } = req.query;
        let query = 'SELECT * FROM products';
        let params = [];
        
        if (category && category !== 'all') {
            query += ' WHERE category_key = $1';
            params.push(category);
        }
        
        query += ' ORDER BY id';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка при получении товаров' });
    }
});

// Получить все категории
app.get('/api/categories', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM categories ORDER BY id');
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка при получении категорий' });
    }
});

// Получить товар по ID
app.get('/api/products/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query('SELECT * FROM products WHERE id = $1', [id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Товар не найден' });
        }
        res.json(result.rows[0]);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка при получении товара' });
    }
});

// Оформление заказа
app.post('/api/orders', async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const { customer, items, totalAmount } = req.body;
        
        // 1. Проверка наличия товаров на складе
        for (const item of items) {
            const check = await client.query('SELECT stock FROM products WHERE id = $1', [item.id]);
            if (check.rows.length === 0) {
                throw new Error(`Товар с id ${item.id} не найден`);
            }
            const available = check.rows[0].stock;
            if (available < item.quantity) {
                throw new Error(`Недостаточно товара "${item.name}" (остаток: ${available})`);
            }
        }
        
        // 2. Сохраняем покупателя
        const customerResult = await client.query(
            `INSERT INTO customers (full_name, phone, email, address, city) 
             VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [customer.fullName, customer.phone, customer.email, customer.address, customer.city || '']
        );
        const customerId = customerResult.rows[0].id;
        
        // 3. Генерируем номер заказа
        const orderNumber = 'ORD-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
        
        // 4. Сохраняем заказ
        const orderResult = await client.query(
            `INSERT INTO orders (customer_id, order_number, total_amount, delivery_comment) 
             VALUES ($1, $2, $3, $4) RETURNING id`,
            [customerId, orderNumber, totalAmount, customer.comment || '']
        );
        const orderId = orderResult.rows[0].id;
        
        // 5. Сохраняем позиции и уменьшаем остатки
        for (const item of items) {
            await client.query(
                `INSERT INTO order_items (order_id, product_id, product_name, quantity, price_at_time) 
                 VALUES ($1, $2, $3, $4, $5)`,
                [orderId, item.id, item.name, item.quantity, item.price]
            );
            await client.query(
                'UPDATE products SET stock = stock - $1 WHERE id = $2',
                [item.quantity, item.id]
            );
        }
        
        await client.query('COMMIT');
        res.json({ success: true, orderNumber });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Ошибка оформления заказа:', err);
        res.status(500).json({ error: err.message || 'Ошибка при оформлении заказа' });
    } finally {
        client.release();
    }
});

// Получить заказы (для админки)
app.get('/api/orders', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT o.*, c.full_name, c.phone, c.address 
            FROM orders o
            JOIN customers c ON o.customer_id = c.id
            ORDER BY o.created_at DESC
        `);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка при получении заказов' });
    }
});
// Обработка сообщений из формы контактов
app.post('/api/contact', async (req, res) => {
    try {
        const { name, email, phone, message } = req.body;
        if (!name || !email || !message) {
            return res.status(400).json({ error: 'Заполните обязательные поля' });
        }
        const query = `
            INSERT INTO contacts (name, email, phone, message)
            VALUES ($1, $2, $3, $4)
        `;
        await pool.query(query, [name, email, phone, message]);
        res.json({ success: true, message: 'Сообщение отправлено' });
    } catch (err) {
        console.error('Ошибка при сохранении сообщения:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    }
});
// ============= АДМИНКА: авторизация =============
const ADMIN_LOGIN = process.env.ADMIN_LOGIN || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';

function requireAuth(req, res, next) {
    const auth = req.headers.authorization;
    if (!auth) {
        res.setHeader('WWW-Authenticate', 'Basic realm="Admin Area"');
        return res.status(401).send('Authentication required');
    }
    const base64Credentials = auth.split(' ')[1];
    const credentials = Buffer.from(base64Credentials, 'base64').toString('ascii');
    const [login, password] = credentials.split(':');
    if (login === ADMIN_LOGIN && password === ADMIN_PASSWORD) {
        return next();
    }
    res.setHeader('WWW-Authenticate', 'Basic realm="Admin Area"');
    res.status(401).send('Invalid credentials');
}

// ============= АДМИНКА API =============

// Получить все товары (полная информация)
app.get('/api/admin/products', requireAuth, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM products ORDER BY id');
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка получения товаров' });
    }
});

// Обновить товар (все поля)
app.put('/api/admin/products/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    const { name, price, old_price, stock, description, category_key, image_url } = req.body;
    try {
        const result = await pool.query(
            `UPDATE products 
             SET name = $1, price = $2, old_price = $3, stock = $4, description = $5, category_key = $6, image_url = $7
             WHERE id = $8 RETURNING *`,
            [name, price, old_price || null, stock, description, category_key, image_url, id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Товар не найден' });
        res.json(result.rows[0]);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка обновления товара' });
    }
});

// Добавить новый товар
app.post('/api/admin/products', requireAuth, async (req, res) => {
    const { name, price, old_price, stock, description, category_key, image_url } = req.body;
    if (!name || !price || !category_key) {
        return res.status(400).json({ error: 'Необходимо указать name, price, category_key' });
    }
    try {
        const result = await pool.query(
            `INSERT INTO products (name, price, old_price, stock, description, category_key, image_url)
             VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
            [name, price, old_price || null, stock || 0, description || '', category_key, image_url || '']
        );
        res.status(201).json(result.rows[0]);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка добавления товара' });
    }
});

// Получить список заказов с данными покупателей
app.get('/api/admin/orders', requireAuth, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT o.*, c.full_name, c.phone, c.email, c.address, c.city
            FROM orders o
            JOIN customers c ON o.customer_id = c.id
            ORDER BY o.created_at DESC
        `);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка получения заказов' });
    }
});

// Обновить статус заказа
app.put('/api/admin/orders/:id/status', requireAuth, async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    const allowedStatuses = ['new', 'confirmed', 'delivered', 'cancelled'];
    if (!allowedStatuses.includes(status)) {
        return res.status(400).json({ error: 'Неверный статус' });
    }
    try {
        const result = await pool.query(
            'UPDATE orders SET status = $1 WHERE id = $2 RETURNING *',
            [status, id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Заказ не найден' });
        }
        res.json(result.rows[0]);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка обновления статуса' });
    }
});

// Получить список категорий (для формы добавления товара)
app.get('/api/admin/categories', requireAuth, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM categories ORDER BY id');
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка получения категорий' });
    }
});
// Страница админки (защищена паролем)
app.get('/admin', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});
// Отдать HTML файл
app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Запуск сервера
app.listen(PORT, () => {
    console.log(` Сервер запущен на http://localhost:${PORT}`);
});
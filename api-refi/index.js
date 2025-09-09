const express = require("express");
const sql = require("mssql");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");

const app = express();
const port = process.env.PORT || 3000;

// CORS seguro: solo tu frontend
app.use(cors({
  origin: ["https://tudominio.com"]
}));

// Rate limiting
app.use(rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 30
}));

// JWT middleware
const JWT_SECRET = process.env.JWT_SECRET || "clave-super-secreta";

app.use((req, res, next) => {
  const authHeader = req.headers["authorization"];
  if (!authHeader) return res.status(401).send("Token requerido");
  const token = authHeader.split(" ")[1];
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = payload;
    next();
  } catch (err) {
    return res.status(403).send("Token inválido");
  }
});

// Conexión a SQL usando variables de entorno
const dbConfig = {
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  server: process.env.DB_HOST,
  database: process.env.DB_NAME,
  options: {
    encrypt: false,
    trustServerCertificate: true,
  },
};

// Endpoint seguro
app.get("/consulta-html", async (req, res) => {
  const { diasVencidos, cuenta, pagoAbono } = req.query;
  if (!diasVencidos || !cuenta || !pagoAbono) return res.status(400).send("Faltan parámetros");

  const dias = parseInt(diasVencidos);
  const pago = parseFloat(pagoAbono);
  if (isNaN(dias) || isNaN(pago)) return res.status(400).send("Parámetros inválidos");

  try {
    const pool = await sql.connect(dbConfig);

    const query = `
      DECLARE @DiasVencidos INT = @pDiasVencidos;     
      DECLARE @Cuenta NVARCHAR(50) = @pCuenta;  
      DECLARE @PagoAbono DECIMAL(18,2) = @pPagoAbono;

      WITH DatosUnicos AS (
        SELECT DISTINCT Cuenta, Descripcion, FechaCorte, MontoTrx
        FROM (
          SELECT * 
          FROM BDDDESARROLLO..CAR_ESTADOCUENTADETALLEACUMULADO
          WHERE FechaCorte <= GETDATE() AND Cuenta = @Cuenta
        ) AS SRC
        WHERE Cuenta = @Cuenta AND
        (
          Descripcion LIKE '%Asistencia%' OR
          Descripcion = 'Emisión Estado de Cuenta' OR
          Descripcion = 'Gestión Cobranza' OR
          Descripcion = 'Interés de Mora' OR
          Descripcion = 'Interés diferido' OR
          Descripcion = 'Interés de gracias'
        ) AND
        DATEDIFF(DAY, FechaCorte, GETDATE()) <= @DiasVencidos
      ),
      Totales AS (
        SELECT 
          CASE WHEN Descripcion LIKE '%Asistencia%' THEN 'Asistencias'
          ELSE Descripcion END AS Nombre,
          SUM(MontoTrx) AS Total
        FROM DatosUnicos
        GROUP BY CASE WHEN Descripcion LIKE '%Asistencia%' THEN 'Asistencias'
                     ELSE Descripcion END
      ),
      CategoriasFijas AS (
        SELECT 'COSTOS' AS Categoria, 'Asistencias' AS Nombre, 1 AS Orden UNION ALL
        SELECT 'COSTOS', 'Emisión Estado de Cuenta', 2 UNION ALL
        SELECT 'COSTOS', 'Gestión Cobranza', 3 UNION ALL
        SELECT 'INTERESES', 'Interés de Mora', 4 UNION ALL
        SELECT 'INTERESES', 'Interés diferido', 5 UNION ALL
        SELECT 'INTERESES', 'Interés de gracias', 6
      ),
      TotalesCompletos AS (
        SELECT 
          c.Categoria,
          c.Nombre,
          ISNULL(t.Total, 0) AS Total,
          c.Orden
        FROM CategoriasFijas c
        LEFT JOIN Totales t ON c.Nombre = t.Nombre
      ),
      Distribucion AS (
        SELECT *,
          SUM(Total) OVER (ORDER BY Orden DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS AcumuladoHastaAhora,
          SUM(Total) OVER (ORDER BY Orden DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS AcumuladoPrevio
        FROM TotalesCompletos
      )
      SELECT Categoria, Nombre,
        CAST(Total AS DECIMAL(18,2)) AS Total,
        CAST(
          CASE 
            WHEN @PagoAbono >= AcumuladoHastaAhora THEN Total
            WHEN @PagoAbono <= ISNULL(AcumuladoPrevio, 0) THEN 0
            ELSE @PagoAbono - ISNULL(AcumuladoPrevio, 0)
          END AS DECIMAL(18,2)
        ) AS Abono,
        CAST(
          CASE 
            WHEN @PagoAbono >= AcumuladoHastaAhora THEN 0
            WHEN @PagoAbono <= ISNULL(AcumuladoPrevio, 0) THEN Total
            ELSE Total - (@PagoAbono - ISNULL(AcumuladoPrevio, 0))
          END AS DECIMAL(18,2)
        ) AS Saldo
      FROM Distribucion
      ORDER BY Orden;
    `;

    const result = await pool
      .request()
      .input("pDiasVencidos", sql.Int, dias)
      .input("pCuenta", sql.NVarChar(50), cuenta)
      .input("pPagoAbono", sql.Decimal(18, 2), pago)
      .query(query);

    let html = `<h3>Detalle de Pago</h3>
    <table border="1" cellpadding="5" cellspacing="0">
      <tr>
        <th>Categoria</th>
        <th>Nombre</th>
        <th>Total</th>
        <th>Abono</th>
        <th>Saldo</th>
      </tr>`;

    result.recordset.forEach(r => {
      html += `<tr>
        <td>${r.Categoria}</td>
        <td>${r.Nombre}</td>
        <td>${r.Total.toFixed(2)}</td>
        <td>${r.Abono.toFixed(2)}</td>
        <td>${r.Saldo.toFixed(2)}</td>
      </tr>`;
    });

    html += `</table>`;
    res.send(html);

  } catch (err) {
    console.error("Error interno:", err);
    res.status(500).send("Error interno del servidor");
  }
});

app.listen(port, () => {
  console.log(`✅ API corriendo en puerto ${port}`);
});
